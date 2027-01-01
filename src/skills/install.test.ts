import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { claimsDone } from '../shared/schema.js';
import { OUTPUT_STYLE_NAME } from '../shared/api.js';
import { filterStyleForSkills, syncClaudeSkills } from '../shared/skills.js';
import { PACKAGE_ROOT, selfCommand } from '../shared/self.js';
import {
  CMD_NAME,
  DRY_RUN_PREFIX,
  HOOK_SPECS,
  STYLES_DIR,
  LAUNCHER_ICON,
  LAUNCHER_ICON_INDEX,
  LNK_NAME,
  PS_DESKTOP_SCRIPT,
  RUN_KEY,
  SKILL_NAMES,
  claudeHomeDir,
  conhostPath,
  describeLauncher,
  describeResult,
  hookCommandLine,
  installLauncher,
  isOurCommand,
  launcherCmdText,
  launcherIcon,
  launcherSpec,
  planHooks,
  psq,
  runInstall,
  runValueReadScript,
  runValueRemoveScript,
  shellToken,
  shortcutScript,
  shortcutSpec,
  type HookChange,
  type LauncherChange,
  type PsRunner,
} from './install.js';
import { EXE_NAME, STAMP_NAME, type CompileRunner } from './launcher.js';
import { LAUNCHER_FILES } from './launcher-files.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_SRC = path.resolve(here, '../../skills');

/**
 * Fake PowerShell: records scripts; answers the desktop query; "saves" the .lnk by creating the file; keeps one Run
 * value (`run`: its command line, null — none) for the uninstall read/remove scripts.
 */
function fakePs(opts: { desktop?: string; failQuery?: boolean; failCreate?: boolean; run?: string | null; failRun?: boolean; runChanged?: boolean } = {}) {
  const scripts: string[] = [];
  const state = { run: opts.run ?? null };
  const runner: PsRunner = (script) => {
    scripts.push(script);
    if (script === PS_DESKTOP_SCRIPT) {
      return opts.failQuery ? { status: 1, stdout: '', stderr: 'boom\nmore' } : { status: 0, stdout: `${opts.desktop ?? ''}\r\n`, stderr: '' };
    }
    if (script.includes(RUN_KEY)) {
      if (opts.failRun) return { status: 1, stdout: '', stderr: 'Get-ItemProperty : Access denied\r\nmore' };
      if (script.includes('Remove-ItemProperty')) {
        if (opts.runChanged) return { status: 0, stdout: 'changed\r\n', stderr: '' };
        state.run = null;
        return { status: 0, stdout: 'removed\r\n', stderr: '' };
      }
      return { status: 0, stdout: state.run === null ? 'absent\r\n' : `value:${state.run}\r\n`, stderr: '' };
    }
    if (opts.failCreate) return { status: 1, stdout: '', stderr: 'Exception: cannot save' };
    const m = /CreateShortcut\('(.+?)'\)/.exec(script);
    if (m) {
      fs.mkdirSync(path.dirname(m[1]), { recursive: true });
      fs.writeFileSync(m[1], 'lnk');
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  return { scripts, runner, state };
}

const FAKE_CSC = 'C:\\fake\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
let srcDir: string;
/** QED.cs stand-in: these tests never read the real one (the real compile is in launcher.test.ts) */
let FAKE_SOURCE: string;
beforeAll(() => {
  srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-install-src-'));
  FAKE_SOURCE = path.join(srcDir, 'QED.cs');
  fs.writeFileSync(FAKE_SOURCE, 'static class Program { static void Main() { } }\n');
});
afterAll(() => {
  fs.rmSync(srcDir, { recursive: true, force: true });
});

/** Fake csc: records each call with the sources it saw; "compiles" by writing the `/out:` file, or fails with `fail`. */
function fakeCompile(opts: { fail?: string } = {}) {
  const calls: { csc: string; args: string[]; cwd: string; qedCs: string; qedBuild: string }[] = [];
  const run: CompileRunner = (csc, args, cwd) => {
    calls.push({ csc, args, cwd, qedCs: fs.readFileSync(path.join(cwd, 'QED.cs'), 'utf8'), qedBuild: fs.readFileSync(path.join(cwd, 'QedBuild.cs'), 'utf8') });
    if (opts.fail) return { status: 1, stdout: `${opts.fail}\r\n`, stderr: '' };
    fs.writeFileSync(args.find((a) => a.startsWith('/out:'))!.slice('/out:'.length), 'MZ fake QED.exe');
    return { status: 0, stdout: '', stderr: '' };
  };
  return { calls, run };
}
/** launcher options that never spawn csc.exe and never read the real QED.cs */
const fakeBuild = (compile: CompileRunner = fakeCompile().run) => ({ csc: FAKE_CSC, compile, source: FAKE_SOURCE, version: '0.0.0-test' });

const EXTRA_CMD = 'node C:/tools/extra.js';
const FOREIGN_CMD = 'echo pre-tool-use';
const FOREIGN_STOP_CMD = 'notify-send stop';

type Json = Record<string, any>;

function foreignSettings(): Json {
  return {
    model: 'opus',
    hooks: {
      SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: EXTRA_CMD, timeout: 10 }] }],
      Stop: [
        { hooks: [{ type: 'command', command: EXTRA_CMD, timeout: 10 }] },
        { matcher: '', hooks: [{ type: 'command', command: FOREIGN_STOP_CMD, timeout: 5 }] },
      ],
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: FOREIGN_CMD, timeout: 10 }] }],
      SubagentStop: [{ hooks: [{ type: 'command', command: EXTRA_CMD, timeout: 10 }] }],
    },
    permissions: { allow: ['Bash(git *)'] },
  };
}

let home: string;
let settingsPath: string;
let desktop: string;
let pkg: string;
/** runInstall options that keep every write inside `home` and never spawn PowerShell or csc.exe */
const base = () => ({ claudeHome: home, skillsSource: SKILLS_SRC, desktopDir: desktop, launcherDir: pkg, runner: fakePs().runner, platform: 'win32' as const, ...fakeBuild() });
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-install-'));
  settingsPath = path.join(home, 'settings.json');
  desktop = path.join(home, 'Desktop');
  pkg = path.join(home, 'pkg');
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const readSettings = (): Json => JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
const ours = (s: Json, event: string): any[] =>
  ((s.hooks?.[event] ?? []) as any[]).flatMap((g) => (g.hooks ?? []).filter((h: any) => isOurCommand(h.command, HOOK_SPECS.find((x) => x.event === event)!.arg)));
const handlers = (s: Json, event: string): any[] => ((s.hooks?.[event] ?? []) as any[]).flatMap((g) => g.hooks ?? []);

describe('install: recognition', () => {
  it('recognises our command on any package path and ignores foreign handlers', () => {
    expect(isOurCommand(hookCommandLine('stop'), 'stop')).toBe(true);
    expect(isOurCommand('"C:\\Program Files\\nodejs\\node.exe" "C:\\old path\\qed\\dist\\cli.js" hook stop', 'stop')).toBe(true);
    expect(isOurCommand('/usr/bin/node /home/dev/qed/src/cli.ts hook session-start', 'session-start')).toBe(true);
    expect(isOurCommand('/usr/bin/node /home/dev/qed/dist/cli.js hook session-start', 'stop')).toBe(false);
    expect(isOurCommand('/usr/bin/node /home/dev/qed/dist/cli.js hook stop-now', 'stop')).toBe(false);
    expect(isOurCommand(EXTRA_CMD, 'stop')).toBe(false);
    expect(isOurCommand(undefined, 'stop')).toBe(false);
  });

  it('hook command line: absolute, bash-safe (no raw backslashes), quoted when needed, recognisable', () => {
    const line = hookCommandLine('session-start');
    expect(line.endsWith(' hook session-start')).toBe(true);
    expect(isOurCommand(line, 'session-start')).toBe(true);
    const [node, ...rest] = selfCommand();
    expect(line.startsWith(shellToken(node))).toBe(true);
    for (const p of rest) expect(line).toContain(shellToken(p));
    if (process.platform === 'win32') {
      // an unquoted backslash is bash's escape char → the command must not contain any outside quotes
      expect(line.replace(/"[^"]*"/g, '')).not.toMatch(/\\/);
    }
    // quoting rules
    expect(shellToken('C:\\Program Files\\nodejs\\node.exe')).toBe(process.platform === 'win32' ? '"C:/Program Files/nodejs/node.exe"' : '"C:\\\\Program Files\\\\nodejs\\\\node.exe"');
    expect(shellToken('/usr/bin/node')).toBe('/usr/bin/node');
    expect(shellToken('hook')).toBe('hook');
    expect(shellToken('C:\\Work\\Пользователь\\мои проекты\\qed\\dist\\cli.js')).toMatch(/^".*cli\.js"$/);
    expect(shellToken("C:/Work/O'Brien/qed/dist/cli.js")).toBe('"C:/Work/O\'Brien/qed/dist/cli.js"');
    expect(shellToken('/home/dev/$proj/cli.js')).toBe('"/home/dev/\\$proj/cli.js"');
    // recognition works for both separators and cyrillic/space paths
    const cyr = '"C:/Work/Пользователь/мои проекты/qed/dist/cli.js" hook stop';
    expect(isOurCommand(`"C:/nodejs/node.exe" ${cyr}`, 'stop')).toBe(true);
    expect(isOurCommand('"C:\\nodejs\\node.exe" "C:\\Work\\Пользователь\\мои проекты\\qed\\dist\\cli.js" hook stop', 'stop')).toBe(true);
  });

  it('claudeHomeDir: QED_CLAUDE_HOME > CLAUDE_CONFIG_DIR > ~/.claude', () => {
    expect(claudeHomeDir({ QED_CLAUDE_HOME: home })).toBe(path.resolve(home));
    expect(claudeHomeDir({ CLAUDE_CONFIG_DIR: home })).toBe(path.resolve(home));
    expect(claudeHomeDir({})).toBe(path.resolve(path.join(os.homedir(), '.claude')));
  });
});

describe('install: planHooks (pure)', () => {
  const cmd = (arg: string) => `node /pkg/dist/cli.js hook ${arg}`;

  it('adds seven events to settings without hooks key', () => {
    const { next, hooks } = planHooks({ model: 'x' }, { uninstall: false, commandLine: cmd, file: 'f' });
    expect(Object.keys(next)).toEqual(['model', 'hooks']);
    expect(Object.keys(next.hooks as object)).toEqual(HOOK_SPECS.map((s) => s.event));
    expect(hooks.map((h: HookChange) => h.action)).toEqual(['added', 'added', 'added', 'added', 'added', 'added', 'added']);
    // Agent/Task/SendMessage calls: drops `name` (T-058), adds report rule (T-175), applies profile delivery (T-367)
    expect((next.hooks as Json).PreToolUse).toEqual([{ matcher: 'Agent|Task|SendMessage', hooks: [{ type: 'command', command: cmd('agent-call'), timeout: 5 }] }]);
    const n = (next.hooks as Json).Notification[0];
    expect(n).toEqual({
      matcher: 'permission_prompt|idle_prompt|elicitation_dialog|elicitation_url_dialog|agent_needs_input',
      hooks: [{ type: 'command', command: cmd('notification'), timeout: 3 }],
    });
    expect((next.hooks as Json).SessionEnd[0].hooks[0].timeout).toBe(1);
    expect((next.hooks as Json).SessionStart[0]).toEqual({ matcher: '', hooks: [{ type: 'command', command: cmd('session-start'), timeout: 5 }] });
  });

  it('is idempotent and byte-stable on a second run', () => {
    const first = planHooks(foreignSettings(), { uninstall: false, commandLine: cmd, file: 'f' }).next;
    const second = planHooks(first, { uninstall: false, commandLine: cmd, file: 'f' });
    expect(JSON.stringify(second.next)).toBe(JSON.stringify(first));
    expect(second.hooks.every((h) => h.action === 'unchanged')).toBe(true);
  });

  it('updates an entry written for an old package path instead of duplicating it', () => {
    const old = { hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'node "C:\\old\\qed\\dist\\cli.js" hook stop', timeout: 10 }] }] } };
    const { next, hooks } = planHooks(old, { uninstall: false, commandLine: cmd, file: 'f' });
    const stop = (next.hooks as Json).Stop;
    expect(stop).toHaveLength(1);
    expect(stop[0].hooks[0].command).toBe(cmd('stop'));
    expect(hooks.find((h) => h.event === 'Stop')!.action).toBe('updated');
  });

  it('rejects hooks that is not an object or an event list that is not an array, without changes', () => {
    const file = path.join('C:', 'u', '.claude', 'settings.json');
    expect(() => planHooks({ hooks: [] }, { uninstall: false, commandLine: cmd, file })).toThrow(`settings.json: поле hooks должно быть объектом — ничего не изменено (${file})`);
    expect(() => planHooks({ hooks: { Stop: {} } }, { uninstall: false, commandLine: cmd, file })).toThrow(`settings.json: поле hooks.Stop должно быть списком — ничего не изменено (${file})`);
  });

  it('keeps malformed foreign groups untouched', () => {
    const s = { hooks: { Stop: ['garbage', { matcher: '', hooks: 'nope' }] } };
    const { next } = planHooks(s, { uninstall: false, commandLine: cmd, file: 'f' });
    const stop = (next.hooks as Json).Stop;
    expect(stop[0]).toBe('garbage');
    expect(stop[1]).toEqual({ matcher: '', hooks: 'nope' });
    expect(stop[2].hooks[0].command).toBe(cmd('stop'));
  });
});

describe('install: filesystem', () => {
  it('double install → one our hook per event, foreign kept, backup once', () => {
    fs.writeFileSync(settingsPath, JSON.stringify(foreignSettings(), null, 4));
    const r1 = runInstall({ ...base() });
    expect(r1.settingsChanged).toBe(true);
    expect(r1.backup).toMatch(/settings\.json\.bak-\d{8}-\d{6}$/);
    expect(fs.existsSync(r1.backup!)).toBe(true);
    expect(JSON.parse(fs.readFileSync(r1.backup!, 'utf8'))).toEqual(foreignSettings());

    const r2 = runInstall({ ...base() });
    expect(r2.settingsChanged).toBe(false);
    expect(r2.backup).toBeNull();
    expect(r2.hooks.every((h) => h.action === 'unchanged')).toBe(true);
    expect(fs.readdirSync(home).filter((f) => f.includes('.bak-'))).toHaveLength(1);

    const s = readSettings();
    for (const spec of HOOK_SPECS) {
      expect(ours(s, spec.event)).toHaveLength(1);
      expect(ours(s, spec.event)[0]).toEqual({ type: 'command', command: hookCommandLine(spec.arg), timeout: spec.timeout });
    }
    expect(handlers(s, 'SessionStart').map(h => h.command)).toContain(EXTRA_CMD);
    expect(handlers(s, 'Stop').map(h => h.command)).toContain(EXTRA_CMD);
    expect(handlers(s, 'Stop').map((h) => h.command)).toContain(FOREIGN_STOP_CMD);
    // a foreign PreToolUse handler stays, ours comes after it with its own matcher; other events untouched
    expect(s.hooks.PreToolUse).toEqual([...foreignSettings().hooks.PreToolUse, { matcher: 'Agent|Task|SendMessage', hooks: [{ type: 'command', command: hookCommandLine('agent-call'), timeout: 5 }] }]);
    expect(s.hooks.SubagentStop).toEqual(foreignSettings().hooks.SubagentStop);
    expect(s.model).toBe('opus');
    expect(s.permissions).toEqual({ allow: ['Bash(git *)'] });
    // 2-space indent + trailing newline
    const text = fs.readFileSync(settingsPath, 'utf8');
    expect(text.endsWith('}\n')).toBe(true);
    expect(text).toContain('\n  "hooks": {');

    // skills copied
    for (const name of SKILL_NAMES) {
      const f = path.join(home, 'skills', name, 'SKILL.md');
      expect(fs.existsSync(f)).toBe(true);
      expect(fs.readFileSync(f, 'utf8')).toContain(`name: ${name}`);
    }
    expect(r2.skills.map((x) => x.action)).toEqual(SKILL_NAMES.map(() => 'unchanged'));

    // launcher: QED.exe built once (the stamp matches on the second run), shortcut re-created → QED.exe, cmd byte-stable
    expect(r1.launcher).toMatchObject({
      lnk: path.join(desktop, LNK_NAME),
      lnkAction: 'created',
      lnkTarget: 'exe',
      cmd: path.join(pkg, CMD_NAME),
      cmdAction: 'written',
      exe: path.join(pkg, EXE_NAME),
      exeAction: 'built',
    });
    expect(r2.launcher).toMatchObject({ lnkAction: 'updated', lnkTarget: 'exe', cmdAction: 'unchanged', exeAction: 'unchanged' });
    expect(r1.launcher.autostart).toBeUndefined(); // install never touches the Run value
    expect(fs.existsSync(path.join(desktop, LNK_NAME))).toBe(true);
    expect(fs.existsSync(path.join(pkg, EXE_NAME))).toBe(true);
    expect(fs.existsSync(path.join(pkg, STAMP_NAME))).toBe(true);
    expect(fs.readFileSync(path.join(pkg, CMD_NAME), 'utf8')).toMatch(/ serve --open %\*\r\n$/);
  });

  it('install without settings.json creates it with only our hooks', () => {
    const r = runInstall({ ...base() });
    expect(r.backup).toBeNull();
    const s = readSettings();
    expect(Object.keys(s)).toEqual(['hooks']);
    expect(Object.keys(s.hooks)).toEqual(HOOK_SPECS.map((x) => x.event));
  });

  it('uninstall removes ours, keeps foreign hooks, deletes skills, backs up', () => {
    fs.writeFileSync(settingsPath, JSON.stringify(foreignSettings()));
    runInstall({ ...base() });
    const r = runInstall({ ...base(), uninstall: true });
    expect(r.settingsChanged).toBe(true);
    expect(r.backup).not.toBeNull();
    expect(r.hooks.every((h) => h.action === 'removed')).toBe(true);
    const s = readSettings();
    for (const spec of HOOK_SPECS) expect(ours(s, spec.event)).toHaveLength(0);
    expect(s.hooks.SessionStart).toEqual(foreignSettings().hooks.SessionStart);
    expect(s.hooks.UserPromptSubmit).toBeUndefined();
    expect(handlers(s, 'Stop').map((h) => h.command)).toEqual([EXTRA_CMD, FOREIGN_STOP_CMD]);
    expect(s.hooks.PreToolUse).toEqual(foreignSettings().hooks.PreToolUse);
    expect(s.hooks.SubagentStop).toEqual(foreignSettings().hooks.SubagentStop);
    for (const name of SKILL_NAMES) expect(fs.existsSync(path.join(home, 'skills', name))).toBe(false);
    expect(r.skills.map((x) => x.action)).toEqual(SKILL_NAMES.map(() => 'removed'));
    expect(r.launcher).toMatchObject({ lnkAction: 'removed', lnkTarget: null, cmdAction: 'removed', exeAction: 'removed', autostart: 'absent' });
    expect(fs.existsSync(path.join(desktop, LNK_NAME))).toBe(false);
    expect(fs.existsSync(path.join(pkg, CMD_NAME))).toBe(false);
    expect(fs.existsSync(path.join(pkg, EXE_NAME))).toBe(false);
    expect(fs.existsSync(path.join(pkg, STAMP_NAME))).toBe(false);

    const again = runInstall({ ...base(), uninstall: true });
    expect(again.settingsChanged).toBe(false);
    expect(again.hooks.every((h) => h.action === 'absent')).toBe(true);
    expect(again.skills.every((x) => x.action === 'absent')).toBe(true);
    expect(again.launcher).toMatchObject({ lnkAction: 'absent', cmdAction: 'absent', exeAction: 'absent', autostart: 'absent' });
  });

  it('uninstall on settings with only our hooks drops the hooks key', () => {
    runInstall({ ...base() });
    runInstall({ ...base(), uninstall: true });
    expect(readSettings()).toEqual({});
  });

  it('broken JSON → error with path, nothing changed', () => {
    fs.writeFileSync(settingsPath, '{ "hooks": { oops ');
    const before = fs.readdirSync(home);
    expect(() => runInstall({ ...base() })).toThrow(/^settings\.json: не читается как JSON \(.+\) — ничего не изменено \(.+settings\.json\)$/);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe('{ "hooks": { oops ');
    expect(fs.readdirSync(home)).toEqual(before);
    expect(fs.existsSync(path.join(home, 'skills'))).toBe(false);
  });

  it('hooks as array (broken structure) → error, nothing changed', () => {
    const broken = '{"hooks": [1, 2]}';
    fs.writeFileSync(settingsPath, broken);
    expect(() => runInstall({ ...base() })).toThrow(/hooks должно быть объектом/);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(broken);
    expect(fs.readdirSync(home)).toEqual(['settings.json']);
  });

  it('BOM-prefixed and empty settings.json are accepted', () => {
    fs.writeFileSync(settingsPath, '\uFEFF{"model":"x"}');
    runInstall({ ...base() });
    expect(readSettings().model).toBe('x');
    fs.writeFileSync(settingsPath, '\n');
    const r = runInstall({ ...base() });
    expect(r.settingsChanged).toBe(true);
    expect(Object.keys(readSettings())).toEqual(['hooks']);
  });

  it('--dry-run writes nothing and reports the plan', () => {
    fs.writeFileSync(settingsPath, JSON.stringify(foreignSettings()));
    const r = runInstall({ ...base(), dryRun: true });
    expect(r.dryRun).toBe(true);
    expect(r.settingsChanged).toBe(true);
    expect(r.backup).toBeNull();
    expect(r.hooks.map((h) => h.action)).toEqual(['added', 'added', 'added', 'added', 'added', 'added', 'added']);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(JSON.stringify(foreignSettings()));
    expect(fs.readdirSync(home)).toEqual(['settings.json']);
    const lines = describeResult(r);
    expect(DRY_RUN_PREFIX).toBe('[пробный прогон] ');
    expect(lines.every((l) => l.startsWith('[пробный прогон] '))).toBe(true);
    expect(lines.join('\n')).toContain('ничего не записано');
    // future tense: nothing has happened yet
    expect(lines).toContain('[пробный прогон] обработчик SessionStart: будет добавлен (ждёт до 5 с)');
    expect(lines).toContain('[пробный прогон] обработчик UserPromptSubmit: будет добавлен (ждёт до 75 с)');
    expect(lines).toContain('[пробный прогон] навык /qed-task: будет скопирован');
    expect(lines).toContain(`[пробный прогон] settings.json: будет записан · ${settingsPath} (ничего не записано)`);
    expect(r.launcher).toMatchObject({ lnk: path.join(desktop, LNK_NAME), lnkAction: 'created', lnkTarget: 'exe', cmdAction: 'written', exeAction: 'built' });
    expect(fs.existsSync(desktop)).toBe(false);
    expect(fs.existsSync(pkg)).toBe(false);
    expect(lines).toContain(`[пробный прогон] ${EXE_NAME}: будет собран · ${path.join(pkg, EXE_NAME)}`);
    expect(lines).toContain(`[пробный прогон] ярлык ${LNK_NAME}: будет создан · ${path.join(desktop, LNK_NAME)}`);
    expect(lines).toContain(`[пробный прогон] ${CMD_NAME}: будет записан · ${path.join(pkg, CMD_NAME)}`);
  });

  it('styles of answers: neither style overwrites or removes a pre-existing file', () => {
    const dir = path.join(home, STYLES_DIR);
    const sdvg = path.join(dir, 'qed-sdvg.md');
    const sut = path.join(dir, 'sut.md');
    const theirs = '---\nname: Sut\n---\nмой стиль\n';
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(sut, theirs);
    fs.writeFileSync(sdvg, 'старая версия');
    const r = runInstall({ ...base() });
    expect(r.styles.map((s) => [s.file, s.action])).toEqual([
      ['qed-sdvg.md', 'kept'],
      ['sut.md', 'kept'],
    ]);
    const shipped = fs.readFileSync(path.join(PACKAGE_ROOT, STYLES_DIR, 'qed-sdvg.md'), 'utf8');
    expect(fs.readFileSync(sdvg, 'utf8')).toBe('старая версия');
    // the name Claude Code knows it by — the board's `outputStyle` of «СДВГ»
    expect(shipped).toMatch(new RegExp(`^---\\nname: ${OUTPUT_STYLE_NAME.adhd}\\n`));
    expect(fs.readFileSync(path.join(PACKAGE_ROOT, STYLES_DIR, 'sut.md'), 'utf8')).toMatch(new RegExp(`^---\\nname: ${OUTPUT_STYLE_NAME.sut}\\n`));
    // the board starts the second opinion by this line: the style keeps it word for word
    expect(shipped).toContain('«Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».»');
    // T-276: four modes, priority over global defaults, no empty stub, forbid asking to approve without showing the plan, quiet start
    expect(shipped).toContain('отменяет любые стили ответов по умолчанию из глобальных инструкций');
    expect(shipped).toContain('## Четыре режима ответа');
    expect(shipped).toContain('заглушку «Делать ничего не нужно.» не пиши');
    expect(shipped).toContain('Запрещено писать «согласуй план / подтверди вариант / разреши коммит / заводим?» без показа самого плана');
    expect(shipped).toContain('6-строчную анкету (`Делаем / Сложность / Уже решено / Под вопросом / Начну с / Затронет`) в стиле СДВГ не пиши');
    // T-291: a hard budget — after T-276 lines grew into paragraphs with names from the code and measurements
    expect(shipped).toContain('**Строка — одно предложение до 20 слов и один факт.**');
    expect(shipped).toContain('Потолок обычного ответа — **6 строк и ~600 знаков**');
    expect(shipped).toContain('исключения — в «Переключателях юзера»');
    expect(shipped).toContain('Без имён из кода: файлов, функций, флагов, портов, адресов, полей, состояний, ключей настроек.');
    expect(shipped).toContain('## Перед отправкой');
    // T-298 (T-295 V3+): split «короче» (~300 chars) from one-shot understanding mode (≤8 lines, ~800 chars, /qed-visual escape)
    expect(shipped).toContain('«поменьше текста» / «короче» → сжать прошлый ответ до 1–3 коротких строк (до ~300 знаков)');
    expect(shipped).toContain('**режим понимания на один ответ** (дальше снова обычный СДВГ)');
    expect(shipped).toContain('**до 8 коротких строк и ~800 знаков**');
    expect(shipped).toContain('«живой конвейер» из `/qed-visual`');
    expect(shipped).not.toContain('не длиннее прошлого ответа');
    expect(fs.readFileSync(sut, 'utf8')).toBe(theirs);
    expect(describeResult(r)).toContain('стиль ответов «Суть»: твой файл оставлен как есть');
    const dry = runInstall({ ...base(), dryRun: true, uninstall: true });
    expect(dry.styles.map((s) => s.action)).toEqual(['kept', 'kept']);
    expect(fs.existsSync(sdvg)).toBe(true);
    runInstall({ ...base(), uninstall: true });
    expect(fs.readFileSync(sdvg, 'utf8')).toBe('старая версия');
    expect(fs.readFileSync(sut, 'utf8')).toBe(theirs);
    expect(() => runInstall({ ...base(), stylesSource: path.join(home, 'nope') })).toThrow(`стиль ответов «СДВГ» не найден в пакете QED — ничего не изменено (${path.join(home, 'nope', 'qed-sdvg.md')})`);
    expect(fs.existsSync(path.join(home, 'skills', 'qed-task'))).toBe(false);
  });

  it('updates and retires only unchanged managed files, keeps edits across versions and uninstall', () => {
    const source = path.join(home, 'package-skills');
    fs.cpSync(SKILLS_SRC, source, { recursive: true });
    const opts = { ...base(), skillsSource: source };
    const relative = 'qed-task/SKILL.md';
    const target = path.join(home, 'skills', relative);
    const old = 'qed-task/templates/old.txt';
    const fresh = 'qed-task/templates/new.txt';
    const mine = path.join(home, 'skills', 'qed-agent', 'SKILL.md');
    const customStyle = path.join(home, STYLES_DIR, 'qed-sdvg.md');
    fs.mkdirSync(path.dirname(path.join(source, old)), { recursive: true });
    fs.writeFileSync(path.join(source, old), 'old');
    runInstall(opts);
    const manifest = path.join(home, '.qed-install.json');
    expect(JSON.parse(fs.readFileSync(manifest, 'utf8')).files['skills/' + relative]).toMatch(/^[a-f0-9]{64}$/);
    fs.writeFileSync(mine, 'изменённый навык');
    fs.writeFileSync(customStyle, 'изменённый стиль');
    fs.writeFileSync(path.join(source, relative), 'v2');
    fs.unlinkSync(path.join(source, old));
    fs.writeFileSync(path.join(source, fresh), 'fresh');
    const dry = runInstall({ ...opts, dryRun: true });
    expect(dry.keptFiles).toContain('skills/qed-agent/SKILL.md');
    expect(fs.readFileSync(target, 'utf8')).not.toBe('v2');
    expect(runInstall(opts).skills[0].action).toBe('updated');
    expect(fs.readFileSync(target, 'utf8')).toBe('v2');
    expect(fs.existsSync(path.join(home, 'skills', old))).toBe(false);
    expect(fs.readFileSync(path.join(home, 'skills', fresh), 'utf8')).toBe('fresh');
    runInstall(opts);
    runInstall({ ...opts, uninstall: true });
    expect(fs.readFileSync(mine, 'utf8')).toBe('изменённый навык');
    expect(fs.readFileSync(customStyle, 'utf8')).toBe('изменённый стиль');
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(manifest)).toBe(false);
  });

  it('does not adopt files already present without a manifest, or follow a junction', () => {
    const file = path.join(home, 'skills', 'qed-task', 'SKILL.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'до установки');
    const outside = path.join(home, 'unrelated');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(home, 'skills', 'qed-visual'), 'junction');
    runInstall(base());
    expect(fs.readdirSync(outside)).toEqual([]);
    runInstall({ ...base(), uninstall: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('до установки');
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('aborts on damaged or unsafe ownership metadata and concurrent installs', () => {
    const lock = path.join(home, '.qed-install.lock');
    fs.writeFileSync(lock, '123');
    expect(() => runInstall(base())).toThrow(/другая установка/);
    fs.unlinkSync(lock);
    for (const data of ['{', JSON.stringify({ version: 1, files: { 'skills/qed-task/../../settings.json': '0'.repeat(64) } })]) {
      fs.writeFileSync(path.join(home, '.qed-install.json'), data);
      expect(() => runInstall(base())).toThrow(/список файлов/);
      expect(fs.existsSync(settingsPath)).toBe(false);
    }
  });

  it('restores files and settings when writing the new manifest fails', () => {
    const opts = base();
    runInstall(opts);
    const file = path.join(home, 'skills', 'qed-task', 'SKILL.md');
    const original = fs.readFileSync(file);
    const copy = fs.copyFileSync;
    const spy = vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => {
      if (String(to).endsWith('.qed-install.json')) throw new Error('ENOSPC');
      copy(from, to, mode);
    });
    try {
      const src = path.join(home, 'source');
      fs.cpSync(SKILLS_SRC, src, { recursive: true });
      fs.writeFileSync(path.join(src, 'qed-task', 'SKILL.md'), 'new');
      fs.writeFileSync(settingsPath, '{}');
      expect(() => runInstall({ ...opts, skillsSource: src })).toThrow(/ENOSPC/);
      expect(fs.readFileSync(file)).toEqual(original);
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe('{}');
    } finally { spy.mockRestore(); }
    expect(runInstall(opts).skills[0].action).toBe('unchanged');
  });

  it('missing skill source → error before any write', () => {
    fs.writeFileSync(settingsPath, '{}');
    expect(() => runInstall({ ...base(), skillsSource: path.join(home, 'nope') })).toThrow(`навык qed-task не найден в пакете QED — ничего не изменено (${path.join(home, 'nope', 'qed-task')})`);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe('{}');
    expect(fs.readdirSync(home)).toEqual(['settings.json']);
  });

  it('human output: one line per fact, backup on its own line, plain words', () => {
    fs.writeFileSync(settingsPath, '{}');
    const r = runInstall({ ...base() });
    const lines = describeResult(r);
    expect(lines).toEqual([
      `папка Claude Code: ${path.resolve(home)}`,
      'обработчик SessionStart: добавлен (ждёт до 5 с)',
      'обработчик UserPromptSubmit: добавлен (ждёт до 75 с)',
      'обработчик Stop: добавлен (ждёт до 10 с)',
      'обработчик StopFailure: добавлен (ждёт до 3 с)',
      'обработчик Notification: добавлен (ждёт до 3 с)',
      'обработчик SessionEnd: добавлен (ждёт до 1 с)',
      'обработчик PreToolUse: добавлен (ждёт до 5 с)',
      'навык /qed-task: скопирован',
      'навык /qed-done: скопирован',
      'навык /qed-release: скопирован',
      'навык /qed-review: скопирован',
      'навык /qed-agent: скопирован',
      'навык /qed-dispatch: скопирован',
      'навык /qed-notify: скопирован',
      'навык /qed-later: скопирован',
      'навык /qed-visual: скопирован',
      'навык /qed-device: скопирован',
      'стиль ответов «СДВГ»: скопирован',
      'стиль ответов «Суть»: скопирован',
      `${EXE_NAME}: собран · ${path.join(pkg, EXE_NAME)}`,
      `ярлык ${LNK_NAME}: создан · ${path.join(desktop, LNK_NAME)}`,
      `${CMD_NAME}: записан · ${path.join(pkg, CMD_NAME)}`,
      `settings.json: записан · ${settingsPath}`,
      `резервная копия settings.json: ${r.backup}`,
      `команда обработчика SessionStart: ${hookCommandLine('session-start')}`,
    ]);
    // no jargon of the old output, nothing the Stop handler takes for «the task is closed» (Claude retells this):
    // the hook command line is a path, the rest must pass `claimsDone` — a bare «qed-done» would not
    const text = lines.filter((l) => !l.startsWith('команда обработчика')).join('\n');
    expect(text).not.toMatch(/хук|скилл|бэкап|dry-run|timeout/);
    expect(claimsDone(text)).toBe(false);
    expect(claimsDone('навык qed-done: скопирован')).toBe(false); // DONE_MENTION_RE treats the bare skill name as a mention too
    // second run: unchanged, no backup line
    const again = describeResult(runInstall({ ...base() }));
    expect(again).toContain('обработчик Stop: без изменений');
    expect(again).toContain('навык /qed-task: без изменений');
    expect(again).toContain('стиль ответов «СДВГ»: без изменений');
    expect(again).toContain('стиль ответов «Суть»: без изменений');
    expect(again).toContain(`${EXE_NAME}: без изменений · ${path.join(pkg, EXE_NAME)}`);
    expect(again).toContain(`settings.json: без изменений · ${settingsPath}`);
    expect(again.some((l) => l.startsWith('резервная копия'))).toBe(false);
    // uninstall: removed + a backup of what was there
    const un = runInstall({ ...base(), uninstall: true });
    const unLines = describeResult(un);
    expect(unLines).toContain('обработчик SessionStart: удалён');
    expect(unLines).toContain('навык /qed-done: удалён');
    expect(unLines).toContain('стиль ответов «СДВГ»: удалён');
    expect(unLines).toContain('стиль ответов «Суть»: удалён');
    expect(unLines).toContain(`${EXE_NAME}: удалён · ${path.join(pkg, EXE_NAME)}`);
    expect(unLines).toContain('автозапуск при входе в Windows: не было');
    expect(unLines).toContain(`резервная копия settings.json: ${un.backup}`);
    expect(unLines.some((l) => l.startsWith('команда обработчика'))).toBe(false);
    expect(claimsDone([...again, ...unLines].filter((l) => !l.startsWith('команда обработчика')).join('\n'))).toBe(false);
  });
});

describe('install: desktop launcher', () => {
  const node = process.execPath;

  it('spec, PowerShell scripts and cmd: quoted paths, QED.exe or conhost target, QED icon, cwd = package root', () => {
    const pkgQ = path.join(home, "O'Brien pkg");
    const cli = path.join(pkgQ, 'dist', 'cli.js');
    const spec = launcherSpec(path.join(home, 'OneDrive', 'Desktop'), pkgQ, [node, cli]);
    expect(spec).toEqual({
      lnk: path.join(home, 'OneDrive', 'Desktop', LNK_NAME),
      cmd: path.join(pkgQ, CMD_NAME),
      target: node,
      cli: [cli],
      args: `"${cli}" serve --open`,
      cwd: pkgQ,
      icon: `${LAUNCHER_ICON},0`,
      exe: path.join(pkgQ, EXE_NAME),
    });
    // the shortcut → QED.exe: no arguments, a normal window style (QED.exe shows none), cwd = package root
    const script = shortcutScript(shortcutSpec(spec, 'exe', {}));
    const lines = script.split('\n');
    expect(lines[0]).toBe('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8');
    expect(lines).toContain(`$lnk = $sh.CreateShortcut(${psq(spec.lnk)})`);
    expect(lines).toContain(`$lnk.TargetPath = ${psq(path.join(pkgQ, EXE_NAME))}`);
    expect(lines.find((l) => l.startsWith('$lnk.TargetPath'))).toContain("O''Brien");
    expect(lines).toContain("$lnk.Arguments = ''");
    expect(lines).toContain(`$lnk.WorkingDirectory = '${pkgQ.replace(/'/g, "''")}'`);
    expect(lines).toContain('$lnk.WindowStyle = 1');
    expect(lines).toContain(`$lnk.IconLocation = ${psq(`${LAUNCHER_ICON},0`)}`);
    expect(lines[lines.length - 1]).toBe('$lnk.Save()');
    expect(psq("O'Brien")).toBe("'O''Brien'");
    // fallback → conhost --headless node … serve --open --log <QED_HOME>/server.log, minimized
    const log = path.join(home, 'qed home', 'server.log');
    const env = { SystemRoot: 'D:\\Win', QED_HOME: path.join(home, 'qed home') };
    expect(conhostPath(env)).toBe('D:\\Win\\System32\\conhost.exe');
    expect(conhostPath({})).toBe('C:\\Windows\\System32\\conhost.exe');
    const fb = shortcutSpec(spec, 'conhost', env);
    expect(fb).toEqual({
      lnk: spec.lnk,
      target: 'D:\\Win\\System32\\conhost.exe',
      args: `--headless "${node}" "${cli}" serve --open --log "${log}"`,
      cwd: pkgQ,
      icon: `${LAUNCHER_ICON},0`,
      windowStyle: 7,
    });
    const fbLines = shortcutScript(fb).split('\n');
    expect(fbLines).toContain("$lnk.TargetPath = 'D:\\Win\\System32\\conhost.exe'");
    expect(fbLines).toContain(`$lnk.Arguments = ${psq(`--headless "${node}" "${cli}" serve --open --log "${log}"`)}`);
    expect(fbLines).toContain('$lnk.WindowStyle = 7');
    // qed-serve.cmd stays the console launch
    const cmd = launcherCmdText(spec);
    expect(cmd.split('\r\n')).toEqual(['@echo off', expect.stringMatching(/^rem /), `cd /d "${pkgQ}"`, `"${node}" "${cli}" serve --open %*`, '']);
    expect(cmd).toMatch(/^[\x00-\x7f]*$/);
    // default command = selfCommand(): every path quoted, ends with `serve --open`
    const dflt = launcherSpec(desktop);
    expect(dflt.target).toBe(node);
    expect(dflt.cli).toEqual(selfCommand().slice(1));
    expect(dflt.args).toMatch(/^("[^"]+" )+serve --open$/);
    expect(dflt.args).toMatch(/cli\.(js|ts)" serve --open$/);
  });

  it('builds QED.exe before the shortcut: QedBuild gets node, cli, root and version; csc gets the icon', () => {
    const ps = fakePs();
    const fc = fakeCompile();
    const cli = path.join(pkg, 'dist', 'cli.js');
    const r = installLauncher({ uninstall: false, dryRun: false, desktopDir: desktop, launcherDir: pkg, runner: ps.runner, platform: 'win32', env: {}, command: [node, cli], ...fakeBuild(fc.run), version: '1.2.3' });
    expect(r).toEqual({
      lnk: path.join(desktop, LNK_NAME),
      lnkAction: 'created',
      lnkTarget: 'exe',
      cmd: path.join(pkg, CMD_NAME),
      cmdAction: 'written',
      exe: path.join(pkg, EXE_NAME),
      exeAction: 'built',
    });
    expect(fc.calls).toHaveLength(1);
    const call = fc.calls[0];
    expect(call.csc).toBe(FAKE_CSC);
    expect(call.qedCs).toBe(fs.readFileSync(FAKE_SOURCE, 'utf8'));
    expect(call.qedBuild).toContain(`public const string Node = @"${node}";`);
    expect(call.qedBuild).toContain(`public static readonly string[] Cli = { @"${cli}" };`);
    expect(call.qedBuild).toContain(`public const string Root = @"${pkg}";`);
    expect(call.qedBuild).toContain('public const string Version = @"1.2.3";');
    expect(call.args).toContain('/win32icon:favicon.ico');
    expect(call.args).toContain(`/out:${path.join(pkg, `${EXE_NAME}.tmp-${process.pid}`)}`);
    expect(fs.existsSync(call.cwd)).toBe(false); // the compile folder is gone
    const lines = ps.scripts[0].split('\n');
    expect(lines).toContain(`$lnk.TargetPath = ${psq(path.join(pkg, EXE_NAME))}`);
    expect(lines).toContain("$lnk.Arguments = ''");
    expect(lines).toContain('$lnk.WindowStyle = 1');
    expect(describeLauncher(r, false)).toEqual([
      `${EXE_NAME}: собран · ${path.join(pkg, EXE_NAME)}`,
      `ярлык ${LNK_NAME}: создан · ${path.join(desktop, LNK_NAME)}`,
      `${CMD_NAME}: записан · ${path.join(pkg, CMD_NAME)}`,
    ]);
    // same inputs → no compile; another version → rebuilt, the old QED.exe is replaced
    const again = installLauncher({ uninstall: false, dryRun: false, desktopDir: desktop, launcherDir: pkg, runner: ps.runner, platform: 'win32', env: {}, command: [node, cli], ...fakeBuild(fc.run), version: '1.2.3' });
    expect(again).toMatchObject({ exeAction: 'unchanged', lnkTarget: 'exe', lnkAction: 'updated' });
    expect(fc.calls).toHaveLength(1);
    const next = installLauncher({ uninstall: false, dryRun: false, desktopDir: desktop, launcherDir: pkg, runner: ps.runner, platform: 'win32', env: {}, command: [node, cli], ...fakeBuild(fc.run), version: '1.2.4' });
    expect(next).toMatchObject({ exeAction: 'built' });
    expect(fc.calls).toHaveLength(2);
    expect(fs.readdirSync(pkg).filter((f) => f.startsWith(EXE_NAME)).sort()).toEqual([EXE_NAME, STAMP_NAME, LAUNCHER_FILES].sort());
  });

  it('compile error or no csc → the shortcut starts the server through conhost, the reason is in the output', () => {
    const qedHome = path.join(home, 'qed-home');
    const env = { SystemRoot: 'D:\\Win', QED_HOME: qedHome };
    const cli = path.join(pkg, 'dist', 'cli.js');
    const error = 'QED.cs(3,9): error CS1002: Ожидалась ;';
    let ps = fakePs();
    const fc = fakeCompile({ fail: error });
    let r = installLauncher({ uninstall: false, dryRun: false, desktopDir: desktop, launcherDir: pkg, runner: ps.runner, platform: 'win32', env, command: [node, cli], ...fakeBuild(fc.run) });
    expect(r).toMatchObject({ lnkAction: 'created', lnkTarget: 'conhost', exe: path.join(pkg, EXE_NAME), exeAction: 'failed', exeReason: error });
    expect(fs.existsSync(path.join(pkg, EXE_NAME))).toBe(false);
    expect(fs.readdirSync(pkg).some((f) => f.includes('.tmp-'))).toBe(false);
    let lines = ps.scripts[0].split('\n');
    expect(lines).toContain("$lnk.TargetPath = 'D:\\Win\\System32\\conhost.exe'");
    expect(lines).toContain(`$lnk.Arguments = ${psq(`--headless "${node}" "${cli}" serve --open --log "${path.join(qedHome, 'server.log')}"`)}`);
    expect(lines).toContain('$lnk.WindowStyle = 7');
    const out = describeLauncher(r, false);
    expect(out[0]).toBe(`${EXE_NAME}: не собран — ${error} → ярлык запускает сервер через conhost, без значка у часов`);
    expect(out[1]).toBe(`ярлык ${LNK_NAME}: создан · ${path.join(desktop, LNK_NAME)}`);
    expect(claimsDone(out.join('\n'))).toBe(false);

    // no csc: nothing is compiled
    ps = fakePs();
    const none = fakeCompile();
    r = installLauncher({ uninstall: false, dryRun: false, desktopDir: desktop, launcherDir: pkg, runner: ps.runner, platform: 'win32', env, command: [node, cli], ...fakeBuild(none.run), csc: null });
    expect(r).toMatchObject({ lnkTarget: 'conhost', exeAction: 'failed', exeReason: 'нет csc.exe (.NET Framework 4.8.1)' });
    expect(none.calls).toHaveLength(0);
    lines = ps.scripts[0].split('\n');
    expect(lines).toContain("$lnk.TargetPath = 'D:\\Win\\System32\\conhost.exe'");
    // dry-run says the same in the future tense
    const dry = installLauncher({ uninstall: false, dryRun: true, desktopDir: desktop, launcherDir: pkg, runner: ps.runner, platform: 'win32', env, command: [node, cli], ...fakeBuild(none.run), csc: null });
    expect(dry).toMatchObject({ lnkTarget: 'conhost', exeAction: 'failed' });
    expect(describeLauncher(dry, true)[0]).toBe(
      `[пробный прогон] ${EXE_NAME}: не будет собран — нет csc.exe (.NET Framework 4.8.1) → ярлык будет запускать сервер через conhost, без значка у часов`,
    );
  });

  it('icon: the QED .ico of the package; shell32.dll when the .ico is missing', () => {
    expect(fs.existsSync(LAUNCHER_ICON)).toBe(true);
    expect(LAUNCHER_ICON.endsWith(path.join('ui', 'public', 'favicon.ico'))).toBe(true);
    expect(launcherIcon()).toBe(`${LAUNCHER_ICON},0`);
    const missing = path.join(home, 'нет', 'favicon.ico');
    expect(launcherIcon(missing, { SystemRoot: 'D:\\Win' })).toBe('D:\\Win\\System32\\shell32.dll,87');
    expect(launcherIcon(missing, {})).toBe(`C:\\Windows\\System32\\shell32.dll,${LAUNCHER_ICON_INDEX}`);
    // the fallback reaches the shortcut script, single-quoted like every other path; QED.exe gets no /win32icon then
    const ps = fakePs();
    const fc = fakeCompile();
    installLauncher({ uninstall: false, dryRun: false, desktopDir: desktop, launcherDir: pkg, runner: ps.runner, platform: 'win32', iconFile: missing, env: { SystemRoot: 'D:\\Win' }, ...fakeBuild(fc.run) });
    expect(ps.scripts.at(-1)!.split('\n')).toContain("$lnk.IconLocation = 'D:\\Win\\System32\\shell32.dll,87'");
    expect(fc.calls[0].args.some((a) => a.startsWith('/win32icon:'))).toBe(false);
  });

  it('creates the .lnk through the runner and writes qed-serve.cmd; idempotent; explicit desktop → no query', () => {
    const ps = fakePs();
    const o = { uninstall: false, dryRun: false, desktopDir: desktop, launcherDir: pkg, runner: ps.runner, platform: 'win32' as const, env: {}, ...fakeBuild() };
    const r1 = installLauncher(o);
    expect(r1).toEqual({
      lnk: path.join(desktop, LNK_NAME),
      lnkAction: 'created',
      lnkTarget: 'exe',
      cmd: path.join(pkg, CMD_NAME),
      cmdAction: 'written',
      exe: path.join(pkg, EXE_NAME),
      exeAction: 'built',
    });
    expect(ps.scripts).toHaveLength(1);
    expect(ps.scripts[0]).toContain('$lnk.Save()');
    expect(fs.readFileSync(path.join(desktop, LNK_NAME), 'utf8')).toBe('lnk');
    expect(fs.readFileSync(path.join(pkg, CMD_NAME), 'utf8')).toBe(launcherCmdText(launcherSpec(desktop, pkg)));
    const r2 = installLauncher(o);
    expect(r2).toMatchObject({ lnkAction: 'updated', cmdAction: 'unchanged', exeAction: 'unchanged' });
    expect(ps.scripts).toHaveLength(2);
  });

  it.each([false, true])('preserves foreign and edited launch files on install, dry run and uninstall, previously installed=%s', installed => {
    const ps = fakePs();
    const opts = { ...base(), runner: ps.runner, env: {}, uninstall: false, dryRun: false };
    if (installed) installLauncher(opts);
    fs.mkdirSync(desktop, { recursive: true });
    fs.mkdirSync(pkg, { recursive: true });
    const cmd = path.join(pkg, CMD_NAME), link = path.join(desktop, LNK_NAME);
    const edited = launcherCmdText(launcherSpec(desktop, pkg)) + 'echo mine\r\n';
    fs.writeFileSync(cmd, edited);
    fs.writeFileSync(link, 'target: other/QED.exe');
    ps.scripts.length = 0;
    for (const uninstall of [false, true]) {
      for (const dryRun of [true, false]) {
        const result = installLauncher({ ...opts, uninstall, dryRun });
        expect(result).toMatchObject({ cmdAction: 'kept', lnkAction: 'kept', lnkTarget: null });
        expect(describeLauncher(result, dryRun).filter(line => line.includes('сохранён'))).toHaveLength(2);
        expect(fs.readFileSync(cmd, 'utf8')).toBe(edited);
        expect(fs.readFileSync(link, 'utf8')).toBe('target: other/QED.exe');
      }
    }
    expect(ps.scripts.some(s => s.includes('CreateShortcut'))).toBe(false);
  });

  it('two packages sharing the desktop never take ownership of each other’s shortcuts', () => {
    const opts = { ...base(), env: {}, uninstall: false, dryRun: false };
    installLauncher(opts);
    const second = { ...opts, launcherDir: path.join(home, 'other') };
    expect(installLauncher(second)).toMatchObject({ lnkAction: 'kept', cmdAction: 'written' });
    expect(installLauncher({ ...second, uninstall: true })).toMatchObject({ lnkAction: 'kept', cmdAction: 'removed' });
    expect(fs.readFileSync(path.join(desktop, LNK_NAME), 'utf8')).toBe('lnk');
    expect(installLauncher({ ...opts, uninstall: true })).toMatchObject({ lnkAction: 'removed', cmdAction: 'removed' });
  });

  it('checks the shortcut again after PowerShell has produced the replacement', () => {
    const opts = { ...base(), env: {}, uninstall: false, dryRun: false };
    installLauncher(opts);
    const link = path.join(desktop, LNK_NAME);
    const runner: PsRunner = script => {
      fs.writeFileSync(link, 'user edit while saving');
      return opts.runner(script);
    };
    expect(installLauncher({ ...opts, runner }).lnkAction).toBe('kept');
    expect(fs.readFileSync(link, 'utf8')).toBe('user edit while saving');
  });

  it('keeps the existing command and its ownership if copying a replacement fails', () => {
    const opts = { ...base(), env: {}, uninstall: false, dryRun: false };
    installLauncher(opts);
    const cmd = path.join(pkg, CMD_NAME);
    const original = fs.readFileSync(cmd);
    const copy = vi.spyOn(fs, 'copyFileSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    try {
      expect(() => installLauncher({ ...opts, command: ['new-node.exe', 'cli.js'] })).toThrow('disk full');
    } finally {
      copy.mockRestore();
    }
    expect(fs.readFileSync(cmd)).toEqual(original);
    expect(installLauncher(opts).cmdAction).toBe('unchanged');
  });

  it('updates the generated command when the node path changes, but leaves an unreadable ownership record alone', () => {
    const opts = { ...base(), env: {}, uninstall: false, dryRun: false };
    installLauncher(opts);
    const changed = { ...opts, command: [path.join(pkg, 'new-node.exe'), path.join(pkg, 'dist', 'cli.js')] };
    expect(installLauncher(changed).cmdAction).toBe('written');
    const file = path.join(pkg, LAUNCHER_FILES);
    fs.writeFileSync(file, '{bad');
    expect(installLauncher({ ...opts, uninstall: true })).toMatchObject({ cmdAction: 'kept', lnkAction: 'kept' });
    expect(fs.readFileSync(path.join(pkg, CMD_NAME), 'utf8')).toContain('new-node.exe');
    expect(fs.readFileSync(file, 'utf8')).toBe('{bad');
  });

  it('desktop from env QED_DESKTOP_DIR, else from the PowerShell query (last stdout line, trimmed)', () => {
    let ps = fakePs();
    let r = installLauncher({ uninstall: false, dryRun: false, launcherDir: pkg, runner: ps.runner, platform: 'win32', env: { QED_DESKTOP_DIR: desktop }, ...fakeBuild() });
    expect(r.lnk).toBe(path.join(desktop, LNK_NAME));
    expect(ps.scripts.some((s) => s === PS_DESKTOP_SCRIPT)).toBe(false);
    const moved = path.join(home, 'OneDrive', 'Рабочий стол');
    ps = fakePs({ desktop: `${moved}  ` });
    r = installLauncher({ uninstall: false, dryRun: false, launcherDir: pkg, runner: ps.runner, platform: 'win32', env: {}, ...fakeBuild() });
    expect(ps.scripts[0]).toBe(PS_DESKTOP_SCRIPT);
    expect(r).toMatchObject({ lnk: path.join(moved, LNK_NAME), lnkAction: 'created' });
    expect(fs.existsSync(path.join(moved, LNK_NAME))).toBe(true);
  });

  it('PowerShell failures never throw: lnk failed with reason, QED.exe and cmd still written', () => {
    let ps = fakePs({ failQuery: true });
    let r = installLauncher({ uninstall: false, dryRun: false, launcherDir: pkg, runner: ps.runner, platform: 'win32', env: {}, ...fakeBuild() });
    expect(r).toMatchObject({ lnk: null, lnkAction: 'failed', cmdAction: 'written', exeAction: 'built', reason: 'PowerShell не назвал рабочий стол (boom)' });
    expect(fs.existsSync(path.join(pkg, CMD_NAME))).toBe(true);
    expect(fs.existsSync(path.join(pkg, EXE_NAME))).toBe(true);
    ps = fakePs({ failCreate: true });
    r = installLauncher({ uninstall: false, dryRun: false, desktopDir: desktop, launcherDir: pkg, runner: ps.runner, platform: 'win32', env: {}, ...fakeBuild() });
    expect(r).toMatchObject({ lnk: path.join(desktop, LNK_NAME), lnkAction: 'failed', cmdAction: 'unchanged', exeAction: 'unchanged', reason: 'Exception: cannot save' });
    const lines = describeLauncher(r, false);
    expect(lines[0]).toBe(`${EXE_NAME}: без изменений · ${path.join(pkg, EXE_NAME)}`);
    expect(lines[1]).toBe(`ярлык ${LNK_NAME}: не создан — Exception: cannot save · запуск через ${path.join(pkg, CMD_NAME)}`);
    expect(lines[2]).toBe(`${CMD_NAME}: без изменений · ${path.join(pkg, CMD_NAME)}`);
    // status 0 but no file → failed too
    const silent: PsRunner = () => ({ status: 0, stdout: '', stderr: '' });
    r = installLauncher({ uninstall: false, dryRun: false, desktopDir: path.join(home, 'nowhere'), launcherDir: pkg, runner: silent, platform: 'win32', env: {}, ...fakeBuild() });
    expect(r).toMatchObject({ lnkAction: 'failed', reason: 'PowerShell отработал, но файл ярлыка не появился' });
  });

  it('uninstall removes the shortcut, QED.exe, its stamp and cmd, then reports absent; it reads the Run value each time', () => {
    const ps = fakePs();
    const o = { dryRun: false, desktopDir: desktop, launcherDir: pkg, runner: ps.runner, platform: 'win32' as const, env: {}, ...fakeBuild() };
    installLauncher({ ...o, uninstall: false });
    const r = installLauncher({ ...o, uninstall: true });
    expect(r).toMatchObject({ lnkAction: 'removed', lnkTarget: null, cmdAction: 'removed', exeAction: 'removed', autostart: 'absent' });
    expect(fs.existsSync(path.join(desktop, LNK_NAME))).toBe(false);
    expect(fs.existsSync(path.join(pkg, CMD_NAME))).toBe(false);
    expect(fs.readdirSync(pkg)).toEqual([]);
    expect(installLauncher({ ...o, uninstall: true })).toMatchObject({ lnkAction: 'absent', cmdAction: 'absent', exeAction: 'absent', autostart: 'absent' });
    // the create script, then one read of the Run value per uninstall — nothing removed (there was nothing)
    expect(ps.scripts).toHaveLength(3);
    expect(ps.scripts[1]).toBe(runValueReadScript('QED'));
    expect(ps.scripts[2]).toBe(runValueReadScript('QED'));
  });

  it('uninstall removes the Run value only when it starts this QED.exe', () => {
    const exe = path.join(pkg, EXE_NAME);
    const o = { dryRun: false, uninstall: true, desktopDir: desktop, launcherDir: pkg, platform: 'win32' as const, ...fakeBuild() };
    // ours, any case and slashes, with --port → removed (the remove script re-checks the exact text it read)
    const ours = `"${exe.replace(/\\/g, '/').toUpperCase()}" --autostart --port 4351`;
    let ps = fakePs({ run: ours });
    let r = installLauncher({ ...o, runner: ps.runner, env: {} });
    expect(r).toMatchObject({ autostart: 'removed' });
    expect(ps.state.run).toBeNull();
    expect(ps.scripts).toEqual([runValueReadScript('QED'), runValueRemoveScript('QED', ours)]);
    expect(describeLauncher(r, false)).toContain('автозапуск при входе в Windows: убран');
    // another program under the same name → left as is
    const foreign = '"C:\\Program Files\\Other\\QED.exe" --autostart';
    ps = fakePs({ run: foreign });
    r = installLauncher({ ...o, runner: ps.runner, env: {} });
    expect(r).toMatchObject({ autostart: 'foreign', autostartValue: foreign });
    expect(ps.state.run).toBe(foreign);
    expect(ps.scripts.some((s) => s.includes('Remove-ItemProperty'))).toBe(false);
    expect(describeLauncher(r, false)).toContain(`автозапуск при входе в Windows: оставлен — запускает другой файл: ${foreign}`);
    // QED_RUN_VALUE names the value (tests of QED.exe use their own)
    ps = fakePs({ run: `"${exe}" --autostart` });
    r = installLauncher({ ...o, runner: ps.runner, env: { QED_RUN_VALUE: "QED-test-1'2" } });
    expect(r).toMatchObject({ autostart: 'removed' });
    expect(ps.scripts[0]).toBe(runValueReadScript("QED-test-1'2"));
    expect(ps.scripts[0]).toContain("-Name 'QED-test-1''2'");
    // the value changed between the read and the removal → not removed, reported
    ps = fakePs({ run: ours, runChanged: true });
    r = installLauncher({ ...o, runner: ps.runner, env: {} });
    expect(r).toMatchObject({ autostart: 'failed', autostartReason: 'запись изменилась, пока её проверяли → запусти qed install --uninstall ещё раз' });
    expect(ps.state.run).toBe(ours);
    // PowerShell fails → reported, nothing thrown
    ps = fakePs({ failRun: true });
    r = installLauncher({ ...o, runner: ps.runner, env: {} });
    expect(r).toMatchObject({ autostart: 'failed', autostartReason: 'Get-ItemProperty : Access denied' });
    const failed = describeLauncher(r, false);
    expect(failed).toContain('автозапуск при входе в Windows: не проверен — Get-ItemProperty : Access denied');
    expect(claimsDone(failed.join('\n'))).toBe(false);
  });

  it('Run value scripts: the HKCU Run key, the name and the command line single-quoted', () => {
    expect(RUN_KEY).toBe('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run');
    const read = runValueReadScript('QED').split('\n');
    expect(read[0]).toBe('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8');
    expect(read[1]).toBe("$v = (Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'QED' -ErrorAction SilentlyContinue).'QED'");
    expect(read[2]).toBe("if ($null -eq $v) { 'absent' } else { 'value:' + $v }");
    const rm = runValueRemoveScript('QED', `"C:\\O'Brien\\QED.exe" --autostart`).split('\n');
    expect(rm).toContain("$ErrorActionPreference = 'Stop'");
    expect(rm.at(-1)).toBe(
      "if ($v -cne '\"C:\\O''Brien\\QED.exe\" --autostart') { 'changed' } else { Remove-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'QED'; 'removed' }",
    );
  });

  it('dry-run spawns nothing and writes nothing; unknown desktop → lnk null with a placeholder line', () => {
    const ps = fakePs();
    const fc = fakeCompile();
    let r = installLauncher({ uninstall: false, dryRun: true, desktopDir: desktop, launcherDir: pkg, runner: ps.runner, platform: 'win32', env: {}, ...fakeBuild(fc.run) });
    expect(r).toEqual({
      lnk: path.join(desktop, LNK_NAME),
      lnkAction: 'created',
      lnkTarget: 'exe',
      cmd: path.join(pkg, CMD_NAME),
      cmdAction: 'written',
      exe: path.join(pkg, EXE_NAME),
      exeAction: 'built',
    });
    expect(describeLauncher(r, true)[0]).toBe(`[пробный прогон] ${EXE_NAME}: будет собран · ${path.join(pkg, EXE_NAME)}`);
    r = installLauncher({ uninstall: false, dryRun: true, launcherDir: pkg, runner: ps.runner, platform: 'win32', env: {}, ...fakeBuild(fc.run) });
    expect(r).toMatchObject({ lnk: null, lnkAction: 'created', cmdAction: 'written' });
    expect(describeLauncher(r, true)[1]).toBe(`[пробный прогон] ярлык ${LNK_NAME}: будет создан · рабочий стол (путь назовёт PowerShell при установке)`);
    r = installLauncher({ uninstall: true, dryRun: true, launcherDir: pkg, runner: ps.runner, platform: 'win32', env: {}, ...fakeBuild(fc.run) });
    expect(r).toMatchObject({ lnk: null, lnkAction: 'removed', cmdAction: 'absent', exeAction: 'absent', autostart: 'unknown' });
    const un = describeLauncher(r, true);
    expect(un).toContain(`[пробный прогон] ${EXE_NAME}: не было · ${path.join(pkg, EXE_NAME)}`);
    expect(un.at(-1)).toBe(`[пробный прогон] автозапуск при входе в Windows: будет убран, если запускает этот ${EXE_NAME}`);
    expect(claimsDone(un.join('\n'))).toBe(false);
    expect(ps.scripts).toHaveLength(0);
    expect(fc.calls).toHaveLength(0);
    expect(fs.existsSync(desktop)).toBe(false);
    expect(fs.existsSync(pkg)).toBe(false);
  });

  it('dry-run: a current QED.exe → «без изменений»; uninstall of a present one → «будет удалён», nothing touched', () => {
    const ps = fakePs();
    const fc = fakeCompile();
    const o = { desktopDir: desktop, launcherDir: pkg, runner: ps.runner, platform: 'win32' as const, env: {}, ...fakeBuild(fc.run) };
    installLauncher({ ...o, uninstall: false, dryRun: false });
    const before = fs.readdirSync(pkg).sort();
    const r = installLauncher({ ...o, uninstall: false, dryRun: true });
    expect(r).toMatchObject({ exeAction: 'unchanged', lnkTarget: 'exe' });
    expect(describeLauncher(r, true)[0]).toBe(`[пробный прогон] ${EXE_NAME}: без изменений · ${path.join(pkg, EXE_NAME)}`);
    const un = installLauncher({ ...o, uninstall: true, dryRun: true });
    expect(un).toMatchObject({ exeAction: 'removed', autostart: 'unknown' });
    expect(describeLauncher(un, true)[0]).toBe(`[пробный прогон] ${EXE_NAME}: будет удалён · ${path.join(pkg, EXE_NAME)}`);
    expect(fs.readdirSync(pkg).sort()).toEqual(before);
    expect(fc.calls).toHaveLength(1);
    expect(ps.scripts).toHaveLength(1); // the create script of the real install only
  });

  it('not Windows → everything skipped, runner untouched', () => {
    const ps = fakePs();
    const fc = fakeCompile();
    const r = installLauncher({ uninstall: false, dryRun: false, desktopDir: desktop, launcherDir: pkg, runner: ps.runner, platform: 'linux', env: {}, ...fakeBuild(fc.run) });
    expect(r).toEqual({
      lnk: null,
      lnkAction: 'skipped',
      lnkTarget: null,
      cmd: null,
      cmdAction: 'skipped',
      exe: null,
      exeAction: 'skipped',
      reason: 'ярлык, QED.exe и qed-serve.cmd только для Windows',
    });
    expect(ps.scripts).toHaveLength(0);
    expect(fc.calls).toHaveLength(0);
    expect(describeLauncher(r, false)).toEqual([`ярлык ${LNK_NAME}: пропущен · ярлык, QED.exe и qed-serve.cmd только для Windows`]);
  });

  it('uninstall while QED.exe runs: the exe is renamed (a running exe cannot be deleted) and the copy is reported', () => {
    const ps = fakePs();
    const o = { dryRun: false, desktopDir: desktop, launcherDir: pkg, runner: ps.runner, platform: 'win32' as const, env: {}, ...fakeBuild(), now: new Date(2026, 9, 23, 12, 0, 0) };
    installLauncher({ ...o, uninstall: false });
    const realRm = fs.rmSync;
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation(((p: fs.PathLike, opts?: fs.RmOptions) => {
      if (/QED\.exe(\.old-.*)?$/.test(String(p))) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return realRm(p, opts);
    }) as typeof fs.rmSync);
    let r: LauncherChange;
    try {
      r = installLauncher({ ...o, uninstall: true });
    } finally {
      spy.mockRestore();
    }
    const old = path.join(pkg, `${EXE_NAME}.old-20261023-120000`);
    expect(r).toMatchObject({ exeAction: 'removed', exeLeft: [old] });
    expect(fs.existsSync(path.join(pkg, EXE_NAME))).toBe(false);
    expect(fs.existsSync(old)).toBe(true);
    expect(fs.existsSync(path.join(pkg, STAMP_NAME))).toBe(false);
    const lines = describeLauncher(r, false);
    expect(lines).toContain(`${EXE_NAME}: копия запущена, удалить нельзя → выключи сервер из значка у часов и удали файл · ${old}`);
    expect(claimsDone(lines.join('\n'))).toBe(false);
    // the next install deletes the old copy once nothing runs it
    const again = installLauncher({ ...o, uninstall: false });
    expect(again).toMatchObject({ exeAction: 'built' });
    expect(fs.existsSync(old)).toBe(false);
  });
});

describe('install: CLI registration', () => {
  it('qed install --dry-run --json prints only JSON', async () => {
    process.env.QED_CLAUDE_HOME = home;
    process.env.QED_DESKTOP_DIR = desktop;
    const { buildProgram } = await import('../cli.js');
    const chunks: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => chunks.push(a.map(String).join(' '));
    try {
      await buildProgram().parseAsync(['node', 'qed', 'install', '--dry-run', '--json']);
    } finally {
      console.log = origLog;
      delete process.env.QED_CLAUDE_HOME;
      delete process.env.QED_DESKTOP_DIR;
    }
    expect(chunks).toHaveLength(1);
    const j = JSON.parse(chunks[0]);
    expect(j.dryRun).toBe(true);
    expect(j.claudeHome).toBe(path.resolve(home));
    expect(j.hooks).toHaveLength(7);
    expect(fs.existsSync(settingsPath)).toBe(false);
    // dry-run: desktop from env, no PowerShell, nothing written
    expect(j.launcher).toMatchObject({ lnk: path.join(desktop, LNK_NAME), lnkAction: 'created' });
    expect(fs.existsSync(desktop)).toBe(false);
  });
});

describe('skill files', () => {
  it('every description fits the compact ~250-char budget (and 1024-char platform cap)', () => {
    for (const name of SKILL_NAMES) {
      const m = /^description: (.*)$/m.exec(fs.readFileSync(path.join(SKILLS_SRC, name, 'SKILL.md'), 'utf8'));
      expect(m, name).not.toBeNull();
      expect(m![1].length, name).toBeGreaterThan(40);
      expect(m![1].length, name).toBeLessThanOrEqual(260);
    }
  });

  it('the lines of the review Claude repeats (qed-review, qed-done, qed-task) are not a claim of closing (Stop handler)', () => {
    const review = fs.readFileSync(path.join(SKILLS_SRC, 'qed-review', 'SKILL.md'), 'utf8');
    const done = fs.readFileSync(path.join(SKILLS_SRC, 'qed-done', 'SKILL.md'), 'utf8');
    const lineOf = (text: string, start: string) => text.split(/\r?\n/).find((l) => l.trim().startsWith(start));
    const lines = [...['Ревью: 1 блокирующее', 'Исправил:', 'Отклонил:', 'Не по задаче:'].map((s) => lineOf(review, s))];
    for (const line of lines) {
      expect(line).toBeDefined();
      expect(claimsDone(line!), line).toBe(false);
    }
    for (const q of ['«Ревью идёт: смотрят <кто>»', '«Смотрел только Codex: Antigravity — <причина>»']) expect(review).toContain(q);
    expect(done).toContain('«Тебе: ревью ещё идёт — ждать или закрыть без него?»');
    expect(claimsDone('Тебе: ревью ещё идёт — ждать или закрыть без него?')).toBe(false);
    expect(claimsDone('Ревью идёт: смотрят Codex, Antigravity')).toBe(false);
  });

  it('the lines about new tasks that Claude repeats from the skills are not a claim of closing (Stop handler)', () => {
    const readAllMd = (dir: string) =>
      fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.md'))
        .sort()
        .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
        .join('\n\n');
    const task = readAllMd(path.join(SKILLS_SRC, 'qed-task'));
    const done = readAllMd(path.join(SKILLS_SRC, 'qed-done'));
    const lineOf = (text: string, start: string) => text.split(/\r?\n/).find((l) => l.trim().startsWith(start));
    const lines = [
      ...['Вывод:', 'Хочу завести задачу', 'Зачем:', 'Тебе: заводим?', '**Сложность:**', 'Хочу запустить', 'Сам —', 'Тебе: запускаю'].map((start) => lineOf(task, start)),
      ...['Завёл задачи:', 'Задачи не заводил'].map((start) => lineOf(done, start)),
    ];
    for (const line of lines) {
      expect(line).toBeDefined();
      expect(claimsDone(line!), line).toBe(false);
    }
    // the questions about subagents and new tasks, and the lines said instead of them, in one section
    const taskCore = fs.readFileSync(path.join(SKILLS_SRC, 'qed-task', 'SKILL.md'), 'utf8');
    const consent = /\n## Субагенты и новые задачи[^\n]*\n([\s\S]*?)\n## /.exec(taskCore);
    expect(consent).not.toBeNull();
    expect(claimsDone(consent![1])).toBe(false);
  });

  it('T-410: qed-task and qed-done split companion files install/uninstall cleanly, core SKILL.md fits <= 24 KiB, and compressed qed-sdvg.md keeps all modes & switches', () => {
    expect(Buffer.byteLength(fs.readFileSync(path.join(SKILLS_SRC, 'qed-task', 'SKILL.md'), 'utf8'), 'utf8')).toBeLessThanOrEqual(24 * 1024);
    expect(Buffer.byteLength(fs.readFileSync(path.join(SKILLS_SRC, 'qed-agent', 'SKILL.md'), 'utf8'), 'utf8')).toBeLessThanOrEqual(24 * 1024);
    for (const rel of [
      'qed-task/create.md',
      'qed-task/analysis.md',
      'qed-task/memory.md',
      'qed-done/analysis.md',
      'qed-done/examples.md',
    ]) {
      expect(fs.existsSync(path.join(SKILLS_SRC, rel)), rel).toBe(true);
    }
    // Core qed-done protocol retains mandatory validation and closing gates
    const doneCore = fs.readFileSync(path.join(SKILLS_SRC, 'qed-done', 'SKILL.md'), 'utf8');
    for (const required of ['qed validate D-… --run', 'qed done', 'qed release show', 'qed draft', '--resolved', '--dropped-ok']) {
      expect(doneCore, required).toContain(required);
    }
    // Compressed SDVG style keeps budget, 4 modes, 4 switches, /qed-visual isolation and mandatory QED closing line
    const sdvg = fs.readFileSync(path.join(PACKAGE_ROOT, STYLES_DIR, 'qed-sdvg.md'), 'utf8');
    expect(sdvg.length).toBeLessThanOrEqual(4500);
    for (const marker of [
      '1. Итог или статус',
      '2. Вопросы юзера',
      '3. План, выбор или согласование',
      '4. Старт задачи и работа',
      'подробнее',
      'короче',
      '**режим понимания на один ответ**',
      'технически',
      '/qed-visual',
      'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».',
    ]) {
      expect(sdvg, marker).toContain(marker);
    }
    expect(filterStyleForSkills(sdvg, ['qed-visual'])).not.toMatch(/qed-visual/i);

    // Claude Code install copies all split files and uninstall removes them cleanly
    const r1 = runInstall({ ...base() });
    expect(r1.skills.find((s) => s.name === 'qed-task')?.action).toBe('copied');
    expect(r1.skills.find((s) => s.name === 'qed-done')?.action).toBe('copied');
    for (const f of ['SKILL.md', 'create.md', 'analysis.md', 'memory.md']) {
      expect(fs.existsSync(path.join(home, 'skills', 'qed-task', f)), f).toBe(true);
    }
    for (const f of ['SKILL.md', 'analysis.md', 'examples.md']) {
      expect(fs.existsSync(path.join(home, 'skills', 'qed-done', f)), f).toBe(true);
    }
    const r2 = runInstall({ ...base(), uninstall: true });
    expect(r2.skills.find((s) => s.name === 'qed-task')?.action).toBe('removed');
    expect(r2.skills.find((s) => s.name === 'qed-done')?.action).toBe('removed');
    expect(fs.existsSync(path.join(home, 'skills', 'qed-task', 'create.md'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'skills', 'qed-done', 'examples.md'))).toBe(false);
  });

  it('T-288: qed-done skill signs resolved conflict sites with --resolved and its summary line does not trigger Stop', () => {
    const done = fs.readFileSync(path.join(SKILLS_SRC, 'qed-done', 'SKILL.md'), 'utf8');
    expect(done).toContain('--resolved');
    expect(done).not.toContain('`--dropped-ok` без «да» пользователя');
    const summaryLine = 'Свела 3 места с T-014 «Карточка товара», обе правки целы';
    expect(done).toContain('Свела <N> мест с T-NNN «…», обе правки целы');
    expect(claimsDone(summaryLine)).toBe(false);
  });

  it('T-436: qed-task and qed-later align autostart rules with ordinary tasks and allow explicitly ordered subagents', () => {
    const taskSkill = fs.readFileSync(path.join(SKILLS_SRC, 'qed-task', 'SKILL.md'), 'utf8');
    const taskCreate = fs.readFileSync(path.join(SKILLS_SRC, 'qed-task', 'create.md'), 'utf8');
    const laterSkill = fs.readFileSync(path.join(SKILLS_SRC, 'qed-later', 'SKILL.md'), 'utf8');
    for (const [name, text] of [
      ['qed-task/SKILL.md', taskSkill],
      ['qed-task/create.md', taskCreate],
      ['qed-later/SKILL.md', laterSkill],
    ] as const) {
      expect(text, name).not.toContain('обычных субагентов не зови');
      expect(text, name).not.toContain('субагентов не звать');
      expect(text, name).not.toContain('обычных субагентов не звать');
      expect(text, name).not.toContain('пересечение с соседом — сузить свой кусок');
      expect(text, name).not.toContain('Ничего не спрашивать — ни на старте, ни по ходу');
    }
    expect(taskSkill).not.toContain('(если не `--now`)');
    expect(taskSkill).toContain('прямой приказ использовать субагентов — обязательно использовать их');
    expect(taskCreate).toContain('прямой приказ использовать субагентов — обязательно использовать их');
    expect(laterSkill).toContain('при прямом приказе в задаче — обязательно использовать их');
    const deferredSection = /\n## Отложенная задача: запущена по времени\n([\s\S]*?)\n## /.exec(taskCreate);
    expect(deferredSection).not.toBeNull();
    expect(claimsDone(deferredSection![1])).toBe(false);
  });

  it('T-296 / T-299: qed-visual skill and its 4 HTML templates install, update, uninstall cleanly, fit Antigravity 24 KB limit, and are cross-device + CSP-safe', () => {
    const skillFile = path.join(SKILLS_SRC, 'qed-visual', 'SKILL.md');
    const text = fs.readFileSync(skillFile, 'utf8');
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(24 * 1024);
    expect(text).toContain('name: qed-visual');
    for (const part of ['Живой конвейер', 'Экскурсия со стрелками', 'Интервью', 'Карта проекта', 'Отчёт в HTML', 'ноутбук', 'viewport-fit=cover', 'sandbox allow-scripts', 'SendUserFile', 'обратных кавычках', 'output-styles/qed-sdvg.md']) {
      expect(text, part).toContain(part);
    }
    // Chat examples that the agent repeats must never trigger the Stop closing guard
    const chatExamples = [
      'Механика сложная — могу собрать «Живой конвейер» в HTML или провести короткое интервью (5 вопросов А/Б/В).',
      'Тебе: макет, интервью или оставляем текстом?',
      'Собрал «Живой конвейер» по проверке слияния: 3 сценария и 5 станций на одном экране.',
      'Открой макет кнопкой ниже — жми «▶ Автопрогон» или «Следующий шаг →».',
      'Тебе: ответь коротко (например «1А 2Б 3А 4Б 5А» или своими словами).',
      'Собрал HTML-отчёт по замерам кэша: главные цифры сверху, фильтры по разделам и таблица с прокруткой под телефон, ноутбук и ПК.',
      'Открой файл кнопкой ниже — работает прямо в чате и при скачивании.',
    ];
    for (const line of chatExamples) {
      expect(text).toContain(line);
      expect(claimsDone(line), line).toBe(false);
    }

    const templates = ['conveyor.html', 'tour.html', 'project-map.html', 'report.html'];
    for (const tpl of templates) {
      const html = fs.readFileSync(path.join(SKILLS_SRC, 'qed-visual', 'templates', tpl), 'utf8');
      expect(html, tpl).toContain('<!DOCTYPE html>');
      expect(html, tpl).toContain('viewport-fit=cover');
      expect(html, tpl).toContain('env(safe-area-inset-');
      expect(html, tpl).toContain('SF Pro Text');
      expect(html, tpl).toContain('<style>');
      expect(html, tpl).toContain('<script>');
      expect(html, tpl).toContain('@media');
      // Self-contained + CSP `sandbox allow-scripts` safe: no external URLs, no storage/fetch, no Safari 16 lookbehind, no gradients
      expect(html, `${tpl}: no external http/https`).not.toMatch(/https?:\/\//i);
      expect(html, `${tpl}: no protocol-relative URL`).not.toMatch(/["']\/\//);
      expect(html, `${tpl}: no storage/fetch/cookie`).not.toMatch(/\b(?:localStorage|sessionStorage|document\.cookie|fetch\s*\(|pushState)\b/);
      expect(html, `${tpl}: no regex lookbehind`).not.toMatch(/\(\?<[=!]/);
      expect(html, `${tpl}: no gradients`).not.toMatch(/linear-gradient|radial-gradient/i);
      const script = /<script>([\s\S]*?)<\/script>/.exec(html);
      expect(script, `${tpl}: inline script`).not.toBeNull();
      expect(() => new vm.Script(script![1], { filename: tpl }), `${tpl}: valid JS`).not.toThrow();
    }
    expect(fs.readFileSync(path.join(SKILLS_SRC, 'qed-visual', 'templates', 'report.html'), 'utf8')).toContain('@media print');

    // Claude Code install → copies SKILL.md + templates, updates on re-run, keeps unknown templates even on --uninstall
    const r1 = runInstall({ ...base() });
    expect(r1.skills.find((s) => s.name === 'qed-visual')?.action).toBe('copied');
    const dst = path.join(home, 'skills', 'qed-visual');
    expect(fs.existsSync(path.join(dst, 'SKILL.md'))).toBe(true);
    for (const tpl of templates) expect(fs.existsSync(path.join(dst, 'templates', tpl))).toBe(true);

    const stale = path.join(dst, 'templates', 'old.html');
    fs.writeFileSync(stale, 'old');
    const r2 = runInstall({ ...base() });
    expect(r2.skills.find((s) => s.name === 'qed-visual')?.action).toBe('unchanged');
    expect(fs.existsSync(stale)).toBe(true);
    for (const tpl of templates) expect(fs.existsSync(path.join(dst, 'templates', tpl))).toBe(true);

    const r3 = runInstall({ ...base(), uninstall: true });
    expect(r3.skills.find((s) => s.name === 'qed-visual')?.action).toBe('removed');
    expect(fs.readFileSync(stale, 'utf8')).toBe('old');
    expect(fs.existsSync(path.join(dst, 'SKILL.md'))).toBe(false);
  });

  it('T-351: disabling optional skills removes them from ~/.claude/skills, strips /qed-visual from managed qed-sdvg.md, protects user edits/skills, and restores on re-enable', () => {
    // Clean install with all skills enabled
    const r1 = runInstall({ ...base(), disabledSkills: [] });
    expect(r1.skills.find((s) => s.name === 'qed-visual')?.action).toBe('copied');
    const visualDir = path.join(home, 'skills', 'qed-visual');
    const customDir = path.join(home, 'skills', 'my-custom-skill');
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(path.join(customDir, 'SKILL.md'), '---\nname: my-custom-skill\n---\nuser skill\n');
    const sdvgFile = path.join(home, STYLES_DIR, 'qed-sdvg.md');
    expect(fs.readFileSync(sdvgFile, 'utf8')).toContain('/qed-visual');

    // Disable qed-visual via syncClaudeSkills (live toggle path)
    const off = syncClaudeSkills({ claudeHome: home, skillsSource: SKILLS_SRC, disabledSkills: ['qed-visual'] });
    expect(off.skipped).toBe(false);
    expect(off.skills.find((s) => s.name === 'qed-visual')?.action).toBe('removed');
    expect(off.styles.find((s) => s.file === 'qed-sdvg.md')?.action).toBe('updated');
    expect(fs.existsSync(visualDir)).toBe(false);
    // Source files in package skills/ are untouched
    expect(fs.existsSync(path.join(SKILLS_SRC, 'qed-visual', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(SKILLS_SRC, 'qed-visual', 'templates', 'conveyor.html'))).toBe(true);
    // User's custom skill is untouched
    expect(fs.readFileSync(path.join(customDir, 'SKILL.md'), 'utf8')).toContain('my-custom-skill');
    // Managed qed-sdvg.md has no /qed-visual mention while disabled
    expect(fs.readFileSync(sdvgFile, 'utf8')).not.toMatch(/qed-visual/i);
    expect(fs.readFileSync(sdvgFile, 'utf8')).toContain('**режим понимания на один ответ**');

    // Re-run qed install while qed-visual is disabled via settings.json → stays absent
    const qedDir = path.join(home, 'qed-home');
    fs.mkdirSync(qedDir, { recursive: true });
    fs.writeFileSync(path.join(qedDir, 'settings.json'), JSON.stringify({ disabled_skills: ['qed-visual'] }));
    const rDisabled = runInstall({ ...base(), env: { ...process.env, QED_HOME: qedDir } });
    expect(rDisabled.skills.find((s) => s.name === 'qed-visual')?.action).toBe('absent');
    expect(fs.existsSync(visualDir)).toBe(false);
    expect(fs.readFileSync(sdvgFile, 'utf8')).not.toMatch(/qed-visual/i);

    // Re-enable qed-visual → skill + templates + full qed-sdvg.md are restored cleanly
    const on = syncClaudeSkills({ claudeHome: home, skillsSource: SKILLS_SRC, disabledSkills: [] });
    expect(on.skills.find((s) => s.name === 'qed-visual')?.action).toBe('copied');
    expect(on.styles.find((s) => s.file === 'qed-sdvg.md')?.action).toBe('updated');
    expect(fs.existsSync(path.join(visualDir, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(visualDir, 'templates', 'report.html'))).toBe(true);
    expect(fs.readFileSync(sdvgFile, 'utf8')).toContain('/qed-visual');

    // User-modified skill and style are kept untouched on disable
    fs.writeFileSync(path.join(visualDir, 'SKILL.md'), 'моя правка навыка');
    fs.writeFileSync(sdvgFile, '---\nname: SDVG\n---\nмоя правка с /qed-visual\n');
    const kept = syncClaudeSkills({ claudeHome: home, skillsSource: SKILLS_SRC, disabledSkills: ['qed-visual'] });
    expect(kept.skills.find((s) => s.name === 'qed-visual')?.action).toBe('kept');
    expect(kept.styles.find((s) => s.file === 'qed-sdvg.md')?.action).toBe('kept');
    expect(fs.readFileSync(path.join(visualDir, 'SKILL.md'), 'utf8')).toBe('моя правка навыка');
    expect(fs.readFileSync(sdvgFile, 'utf8')).toContain('моя правка с /qed-visual');
  });

  it('T-351: syncClaudeSkills skips non-Claude PCs (onlyIfInstalled) and handles pre-manifest upgrades safely', () => {
    const emptyClaude = path.join(home, 'no-claude');
    const skipped = syncClaudeSkills({ claudeHome: emptyClaude, skillsSource: SKILLS_SRC, disabledSkills: ['qed-visual'], onlyIfInstalled: true });
    expect(skipped.skipped).toBe(true);
    expect(fs.existsSync(emptyClaude)).toBe(false);

    // Pre-manifest upgrade: exact shipped qed-visual and qed-sdvg.md without .qed-install.json
    const legacy = path.join(home, 'legacy-claude');
    fs.cpSync(path.join(SKILLS_SRC, 'qed-visual'), path.join(legacy, 'skills', 'qed-visual'), { recursive: true });
    fs.mkdirSync(path.join(legacy, STYLES_DIR), { recursive: true });
    fs.copyFileSync(path.join(PACKAGE_ROOT, STYLES_DIR, 'qed-sdvg.md'), path.join(legacy, STYLES_DIR, 'qed-sdvg.md'));
    const res = syncClaudeSkills({ claudeHome: legacy, skillsSource: SKILLS_SRC, disabledSkills: ['qed-visual'], onlyIfInstalled: true });
    expect(res.skipped).toBe(false);
    expect(res.skills.find((s) => s.name === 'qed-visual')?.action).toBe('removed');
    expect(fs.existsSync(path.join(legacy, 'skills', 'qed-visual'))).toBe(false);
    expect(fs.readFileSync(path.join(legacy, STYLES_DIR, 'qed-sdvg.md'), 'utf8')).not.toMatch(/qed-visual/i);

    // Pure filterStyleForSkills preserves text byte-for-byte when qed-visual is enabled
    const shipped = fs.readFileSync(path.join(PACKAGE_ROOT, STYLES_DIR, 'qed-sdvg.md'), 'utf8');
    expect(filterStyleForSkills(shipped, [])).toBe(shipped);
    expect(filterStyleForSkills(shipped, ['qed-notify'])).toBe(shipped);
    expect(filterStyleForSkills(shipped, ['qed-visual'])).not.toMatch(/qed-visual/i);
  });
});
