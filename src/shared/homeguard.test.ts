import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimsDone } from './schema.js';
import {
  QED_ALLOW_HOME_WRITE_ENV,
  QED_OWNER_HOME_ENV,
  buildHomeGuardContext,
  checkAgyToolWrite,
  checkClaudeToolWrite,
  checkCodexApprovalWrite,
  checkCodexFileChanges,
  checkShellWriteCommand,
  checkWritePath,
  expandUserPath,
  isHomeGuardEnabled,
  realUserHome,
  resolveStorageDirs,
  storageDirProblem,
  storageRoutingRule,
  validStorageDirInput,
  type HomeGuardContext,
} from './homeguard.js';

describe('homeguard: realUserHome & storage path resolution', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-homeguard-'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('recovers genuine owner home when Antigravity isolates USERPROFILE / HOME', () => {
    const winEnv: NodeJS.ProcessEnv = {
      QED_HOME: 'C:\\Users\\dev\\.qed',
      USERPROFILE: 'C:\\Users\\dev\\.qed\\agy-main\\servers\\session-abc123',
      HOMEDRIVE: 'C:',
      HOMEPATH: '\\Users\\dev',
    };
    expect(realUserHome(winEnv, 'win32', 'C:\\Users\\dev\\.qed\\agy-main\\servers\\session-abc123')).toBe('C:\\Users\\dev');

    const explicitEnv: NodeJS.ProcessEnv = {
      [QED_OWNER_HOME_ENV]: '/Users/dev',
      HOME: '/Users/dev/.qed/agy-main/servers/session-xyz999',
      QED_HOME: '/Users/dev/.qed',
    };
    expect(realUserHome(explicitEnv, 'darwin', '/Users/dev/.qed/agy-main/servers/session-xyz999')).toBe('/Users/dev');

    // Falls back to parent of QED_HOME when HOME/USERPROFILE and fallbackHome are both isolated
    const fallbackEnv: NodeJS.ProcessEnv = {
      HOME: '/home/dev/.qed/agy-sub/child-1',
      QED_HOME: '/home/dev/.qed',
    };
    expect(realUserHome(fallbackEnv, 'linux', '/home/dev/.qed/agy-sub/child-1')).toBe('/home/dev');
  });

  it('auto-detects projects_dir from projects.json / recent.json majority (>=2 outside ~ and notAProject)', () => {
    const home = path.join(tmp, 'home');
    const qedHome = path.join(home, '.qed');
    const vscodeDir = path.join(home, 'VSCode');
    const desktopDir = path.join(home, 'Desktop');
    fs.mkdirSync(qedHome, { recursive: true });
    fs.mkdirSync(path.join(vscodeDir, 'app-a'), { recursive: true });
    fs.mkdirSync(path.join(vscodeDir, 'app-b'), { recursive: true });
    fs.mkdirSync(path.join(home, 'qed'), { recursive: true });
    fs.mkdirSync(path.join(desktopDir, 'tmp-proj'), { recursive: true });

    fs.writeFileSync(
      path.join(qedHome, 'projects.json'),
      JSON.stringify({
        pinned: [path.join(vscodeDir, 'app-a'), path.join(home, 'qed')],
        names: { [path.join(desktopDir, 'tmp-proj')]: 'Desk' },
      }),
    );
    fs.writeFileSync(
      path.join(qedHome, 'recent.json'),
      JSON.stringify([path.join(vscodeDir, 'app-b'), path.join(qedHome, 'chats')]),
    );

    const dirs = resolveStorageDirs({}, { home, qedHomeDir: qedHome });
    expect(dirs.projectsDir).toBe(vscodeDir);
    expect(dirs.projectsSource).toBe('detected');
    expect(dirs.artifactsDir).toBe(path.join(home, 'qed-files'));
    expect(dirs.artifactsSource).toBe('default');
    expect(dirs.reportsDir).toBe(path.join(home, 'qed-files', 'reports'));
    expect(dirs.scratchDir).toBe(path.join(home, 'qed-files', 'scratch'));
    // Lazy: neither qed-files nor reports/ nor scratch/ is created ahead of time
    expect(fs.existsSync(dirs.artifactsDir)).toBe(false);
    expect(fs.existsSync(dirs.reportsDir)).toBe(false);
    expect(fs.existsSync(dirs.scratchDir)).toBe(false);

    // Works even when `home` itself lives inside os.tmpdir() (isolated tests)
    const liveCtx = buildHomeGuardContext({}, { home, qedHomeDir: qedHome });
    expect(checkWritePath(path.join(home, 'stray.md'), liveCtx)).toMatchObject({ allow: false, code: 'home-root-file' });
    expect(checkWritePath(path.join(home, '.gitconfig'), liveCtx)).toEqual({ allow: true });
    expect(checkWritePath(path.join(dirs.reportsDir, '2026-12-24_ok.md'), liveCtx)).toEqual({ allow: true });
    expect(checkWritePath(path.join(vscodeDir, 'app-a', 'src', 'x.ts'), liveCtx)).toEqual({ allow: true });
  });

  it('falls back to first existing candidate (Projects, VSCode, Code, dev, workspace, src) and lazy ~/Projects', () => {
    const home = path.join(tmp, 'home2');
    const qedHome = path.join(home, '.qed');
    fs.mkdirSync(qedHome, { recursive: true });

    // No candidates exist -> lazy ~/Projects without creating it
    const lazy = resolveStorageDirs({}, { home, qedHomeDir: qedHome });
    expect(lazy.projectsDir).toBe(path.join(home, 'Projects'));
    expect(lazy.projectsSource).toBe('default');
    expect(fs.existsSync(lazy.projectsDir)).toBe(false);

    // Create ~/Code and ~/src -> ~/Code comes earlier in candidate order
    fs.mkdirSync(path.join(home, 'Code'), { recursive: true });
    fs.mkdirSync(path.join(home, 'src'), { recursive: true });
    const existing = resolveStorageDirs({}, { home, qedHomeDir: qedHome });
    expect(existing.projectsDir).toBe(path.join(home, 'Code'));
    expect(existing.projectsSource).toBe('existing');

    // Explicit settings override auto-detection
    const custom = resolveStorageDirs(
      { projects_dir: '~/MyWork', artifacts_dir: '~/my-notes' },
      { home, qedHomeDir: qedHome },
    );
    expect(custom.projectsDir).toBe(path.join(home, 'MyWork'));
    expect(custom.projectsSource).toBe('setting');
    expect(custom.artifactsDir).toBe(path.join(home, 'my-notes'));
    expect(custom.artifactsSource).toBe('setting');
  });

  it('falls back artifacts_dir to ~/qed-artifacts when ~/qed-files already contains .qed/config.yaml', () => {
    const home = path.join(tmp, 'home3');
    const qedHome = path.join(home, '.qed');
    fs.mkdirSync(path.join(home, 'qed-files', '.qed'), { recursive: true });
    fs.writeFileSync(path.join(home, 'qed-files', '.qed', 'config.yaml'), 'version: 1\n');

    const dirs = resolveStorageDirs({}, { home, qedHomeDir: qedHome });
    expect(dirs.artifactsDir).toBe(path.join(home, 'qed-artifacts'));
    expect(dirs.artifactsSource).toBe('fallback');
    expect(dirs.reportsDir).toBe(path.join(home, 'qed-artifacts', 'reports'));
    expect(dirs.scratchDir).toBe(path.join(home, 'qed-artifacts', 'scratch'));
  });

  it('validates configured storage directories and rejects ~, drive root, ~/.qed, system folders, and QED repos', () => {
    const home = path.join(tmp, 'home4');
    const qedHome = path.join(home, '.qed');
    const repo = path.join(home, 'my-repo');
    fs.mkdirSync(path.join(repo, '.qed'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.qed', 'config.yaml'), 'version: 1\n');

    expect(validStorageDirInput('~/Projects')).toBe(true);
    expect(validStorageDirInput('~')).toBe(false);
    expect(validStorageDirInput('relative/path')).toBe(false);
    expect(validStorageDirInput('\\\\server\\share')).toBe(false);

    expect(storageDirProblem('~/Projects', 'projects', { home, qedHomeDir: qedHome })).toBeNull();
    expect(storageDirProblem('~/qed-files', 'artifacts', { home, qedHomeDir: qedHome })).toBeNull();
    expect(storageDirProblem(home, 'projects', { home, qedHomeDir: qedHome })).toContain('корень домашней папки');
    expect(storageDirProblem(path.join(qedHome, 'files'), 'artifacts', { home, qedHomeDir: qedHome })).toContain('вне ~/.qed');
    expect(storageDirProblem(path.parse(home).root, 'projects', { home, qedHomeDir: qedHome })).toContain('корень диска');
    expect(storageDirProblem(repo, 'artifacts', { home, qedHomeDir: qedHome })).toContain('.qed/config.yaml');
    expect(storageDirProblem('/etc', 'artifacts', { home: '/home/dev', qedHomeDir: '/home/dev/.qed', platform: 'linux' })).toContain('системную папку');
    expect(storageDirProblem('C:\\Windows', 'projects', { home: 'C:\\Users\\dev', qedHomeDir: 'C:\\Users\\dev\\.qed', platform: 'win32' })).toContain('системную папку');
  });

  it('respects protect_home_root setting and QED_ALLOW_HOME_WRITE=1 escape hatch', () => {
    expect(isHomeGuardEnabled({}, {})).toBe(true);
    expect(isHomeGuardEnabled({ protect_home_root: true }, {})).toBe(true);
    expect(isHomeGuardEnabled({ protect_home_root: false }, {})).toBe(false);
    expect(isHomeGuardEnabled({ protect_home_root: true }, { [QED_ALLOW_HOME_WRITE_ENV]: '1' })).toBe(false);
  });

  it('expands ~, $HOME, %USERPROFILE%, and Git Bash drive paths', () => {
    expect(expandUserPath('~/qed-files/reports', '/Users/dev', 'darwin')).toBe('/Users/dev/qed-files/reports');
    expect(expandUserPath('$HOME/foo.txt', '/home/dev', 'linux')).toBe('/home/dev/foo.txt');
    expect(expandUserPath('%USERPROFILE%\\foo.txt', 'C:\\Users\\dev', 'win32')).toBe('C:\\Users\\dev\\foo.txt');
    expect(expandUserPath('/c/Users/dev/foo.txt', 'C:\\Users\\dev', 'win32')).toBe('C:\\Users\\dev\\foo.txt');
  });
});

describe('homeguard: path and shell protection rules', () => {
  function winCtx(existingDirs: readonly string[], cwd = 'C:\\Users\\dev\\VSCode\\app'): HomeGuardContext {
    const existing = new Set(existingDirs.map((d) => path.win32.resolve(d).toLowerCase()));
    return {
      home: 'C:\\Users\\dev',
      cwd,
      projectsDir: 'C:\\Users\\dev\\VSCode',
      artifactsDir: 'C:\\Users\\dev\\qed-files',
      reportsDir: 'C:\\Users\\dev\\qed-files\\reports',
      scratchDir: 'C:\\Users\\dev\\qed-files\\scratch',
      tmpDir: 'C:\\Users\\dev\\AppData\\Local\\Temp',
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramData: 'C:\\ProgramData' },
      existsDir: (d) => existing.has(path.win32.resolve(d).toLowerCase()),
      checkRealpath: false,
    };
  }

  function posixCtx(existingDirs: readonly string[], platform: 'darwin' | 'linux' = 'darwin'): HomeGuardContext {
    const home = platform === 'darwin' ? '/Users/dev' : '/home/dev';
    const existing = new Set(existingDirs.map((d) => path.posix.resolve(d)));
    return {
      home,
      cwd: `${home}/Projects/app`,
      projectsDir: `${home}/Projects`,
      artifactsDir: `${home}/qed-files`,
      reportsDir: `${home}/qed-files/reports`,
      scratchDir: `${home}/qed-files/scratch`,
      tmpDir: '/tmp',
      platform,
      env: {},
      existsDir: (d) => existing.has(path.posix.resolve(d)),
      checkRealpath: false,
    };
  }

  it('blocks non-dot files in ~ root, new 1st-level folders in ~, nonexistent 1st-level subfolders, drive root, and OS system dirs', () => {
    const ctx = winCtx(['C:\\Users\\dev\\Desktop', 'C:\\Users\\dev\\Downloads', 'C:\\Users\\dev\\Documents', 'C:\\Users\\dev\\VSCode', 'C:\\Users\\dev\\qed']);

    const rootFile = checkWritePath('C:\\Users\\dev\\report.md', ctx);
    expect(rootFile.allow).toBe(false);
    if (!rootFile.allow) {
      expect(rootFile.code).toBe('home-root-file');
      expect(rootFile.reason).toContain(ctx.reportsDir);
      expect(rootFile.reason).toContain(ctx.scratchDir);
      expect(rootFile.reason).toContain(ctx.projectsDir);
      expect(rootFile.reason).toContain('Desktop');
      expect(rootFile.reason).toContain('Downloads');
      expect(claimsDone(rootFile.reason)).toBe(false);
    }

    const tildeFile = checkWritePath('~/stray.txt', ctx);
    expect(tildeFile).toMatchObject({ allow: false, code: 'home-root-file' });

    const newTopDir = checkWritePath('C:\\Users\\dev\\random-dir', { ...ctx, isDirectoryCreate: true });
    expect(newTopDir).toMatchObject({ allow: false, code: 'home-top-dir-create' });

    const nestedInNewTopDir = checkWritePath('C:\\Users\\dev\\random-dir\\file.txt', ctx);
    expect(nestedInNewTopDir).toMatchObject({ allow: false, code: 'home-nonexistent-top-dir' });

    expect(checkWritePath('C:\\junk.txt', ctx)).toMatchObject({ allow: false, code: 'drive-root' });
    expect(checkWritePath('C:\\Windows\\System32\\evil.dll', ctx)).toMatchObject({ allow: false, code: 'system-dir' });
    expect(checkWritePath('C:\\Program Files\\App\\x.txt', ctx)).toMatchObject({ allow: false, code: 'system-dir' });
    expect(checkWritePath('C:\\ProgramData\\x.txt', ctx)).toMatchObject({ allow: false, code: 'system-dir' });

    const mac = posixCtx(['/Users/dev/Desktop', '/Users/dev/Downloads', '/Users/dev/Projects'], 'darwin');
    expect(checkWritePath('/Users/dev/junk.txt', mac)).toMatchObject({ allow: false, code: 'home-root-file' });
    expect(checkWritePath('/etc/hosts', mac)).toMatchObject({ allow: false, code: 'system-dir' });
    expect(checkWritePath('/System/Library/foo', mac)).toMatchObject({ allow: false, code: 'system-dir' });
    expect(checkWritePath('/root-file.txt', mac)).toMatchObject({ allow: false, code: 'drive-root' });
  });

  it('allows dotfiles, dot-dirs, existing subfolders, projects_dir, artifacts_dir (even lazy), tmpdir, and project cwd', () => {
    const ctx = winCtx(['C:\\Users\\dev\\Desktop', 'C:\\Users\\dev\\Downloads', 'C:\\Users\\dev\\Documents', 'C:\\Users\\dev\\qed']);

    expect(checkWritePath('C:\\Users\\dev\\.claude.json', ctx)).toEqual({ allow: true });
    expect(checkWritePath('~/.gitconfig', ctx)).toEqual({ allow: true });
    expect(checkWritePath('~/.ssh/config', ctx)).toEqual({ allow: true });
    expect(checkWritePath('~/.qed/sessions/s1.json', ctx)).toEqual({ allow: true });
    expect(checkWritePath('C:\\Users\\dev\\Desktop\\summary.pdf', ctx)).toEqual({ allow: true });
    expect(checkWritePath('C:\\Users\\dev\\Downloads\\out.csv', ctx)).toEqual({ allow: true });
    expect(checkWritePath('C:\\Users\\dev\\Documents\\note.md', ctx)).toEqual({ allow: true });
    expect(checkWritePath('C:\\Users\\dev\\qed\\src\\index.ts', ctx)).toEqual({ allow: true });
    // Lazy artifacts_dir and projects_dir pass even though neither is in existingDirs
    expect(checkWritePath('C:\\Users\\dev\\qed-files\\reports\\2026-12-24_audit.md', ctx)).toEqual({ allow: true });
    expect(checkWritePath('C:\\Users\\dev\\qed-files\\scratch\\shot.png', ctx)).toEqual({ allow: true });
    expect(checkWritePath('C:\\Users\\dev\\qed-files\\reports', { ...ctx, isDirectoryCreate: true })).toEqual({ allow: true });
    expect(checkWritePath('C:\\Users\\dev\\VSCode\\new-app\\index.ts', ctx)).toEqual({ allow: true });
    expect(checkWritePath('C:\\Users\\dev\\AppData\\Local\\Temp\\x.tmp', ctx)).toEqual({ allow: true });
    expect(checkWritePath('src/file.ts', ctx)).toEqual({ allow: true });
  });

  it('catches shell writes (redirections, mkdir, tee, mv/cp, Set-Content, New-Item, inline python/node) without false positives on reads/cleanup', () => {
    const ctx = winCtx(['C:\\Users\\dev\\Desktop', 'C:\\Users\\dev\\VSCode']);

    expect(checkShellWriteCommand('echo hi > ~/junk.txt', ctx)).toMatchObject({ allow: false, code: 'home-root-file' });
    expect(checkShellWriteCommand('cd ~ && echo hi > junk.txt', ctx)).toMatchObject({ allow: false, code: 'home-root-file' });
    expect(checkShellWriteCommand('mkdir ~/random-folder', ctx)).toMatchObject({ allow: false, code: 'home-top-dir-create' });
    expect(checkShellWriteCommand('New-Item -Path ~ -Name trash.txt -ItemType File', ctx)).toMatchObject({ allow: false, code: 'home-root-file' });
    expect(checkShellWriteCommand('Set-Content -Path C:\\Users\\dev\\out.log -Value "x"', ctx)).toMatchObject({ allow: false, code: 'home-root-file' });
    expect(checkShellWriteCommand('cp report.md ~/', ctx)).toMatchObject({ allow: false, code: 'home-root-file' });
    expect(checkShellWriteCommand('python -c "open(\'~/bad.txt\', \'w\').write(\'x\')"', ctx)).toMatchObject({ allow: false, code: 'home-root-file' });
    expect(checkShellWriteCommand('node -e "fs.writeFileSync(\'C:/Users/dev/bad.js\', \'1\')"', ctx)).toMatchObject({ allow: false, code: 'home-root-file' });
    expect(checkShellWriteCommand('curl -o C:\\Windows\\evil.exe https://example.invalid/x', ctx)).toMatchObject({ allow: false, code: 'system-dir' });
    expect(checkShellWriteCommand('rm -rf /etc/hosts', posixCtx(['/Users/dev/Desktop']))).toMatchObject({ allow: false, code: 'system-dir' });

    // Allowed: reads, null redirects, heredoc body with '>' text, dotfiles, artifacts_dir, moving stray file OUT of ~
    expect(checkShellWriteCommand('cat ~/report.md', ctx)).toEqual({ allow: true });
    expect(checkShellWriteCommand('git status 2>&1', ctx)).toEqual({ allow: true });
    expect(checkShellWriteCommand('echo ok > ~/qed-files/scratch/ok.txt', ctx)).toEqual({ allow: true });
    expect(checkShellWriteCommand('mkdir -p ~/qed-files/reports', ctx)).toEqual({ allow: true });
    expect(checkShellWriteCommand('echo "a > b" > ~/qed-files/scratch/note.txt', ctx)).toEqual({ allow: true });
    expect(checkShellWriteCommand('mv ~/stray.txt ~/qed-files/scratch/stray.txt', ctx)).toEqual({ allow: true });
    expect(checkShellWriteCommand('rm ~/stray.txt', ctx)).toEqual({ allow: true });
    expect(checkShellWriteCommand('cat <<\'EOF\' > ~/qed-files/reports/2026-12-24_test.md\n> ~/not-a-redirect.txt\nEOF', ctx)).toEqual({ allow: true });
    expect(checkShellWriteCommand('echo "[user]" >> ~/.gitconfig', ctx)).toEqual({ allow: true });
    expect(checkShellWriteCommand('python -c "if 2 > 1: print(\'ok\')"', ctx)).toEqual({ allow: true });
  });

  it('evaluates Claude, Antigravity, Codex approval and Codex itemChanges watchdogs', () => {
    const ctx = winCtx(['C:\\Users\\dev\\Desktop', 'C:\\Users\\dev\\VSCode']);

    // Claude Code tools
    expect(checkClaudeToolWrite('Write', { file_path: 'C:\\Users\\dev\\stray.md', content: 'hi' }, ctx)).toMatchObject({ allow: false, code: 'home-root-file' });
    expect(checkClaudeToolWrite('Write', { file_path: 'C:\\Users\\dev\\qed-files\\reports\\2026-12-24_a.md', content: 'hi' }, ctx)).toEqual({ allow: true });
    expect(checkClaudeToolWrite('Bash', { command: 'touch ~/foo.txt' }, ctx)).toMatchObject({ allow: false, code: 'home-root-file' });
    expect(checkClaudeToolWrite('Read', { file_path: 'C:\\Users\\dev\\stray.md' }, ctx)).toEqual({ allow: true });

    // Antigravity tools
    expect(checkAgyToolWrite('write_to_file', { TargetFile: 'C:\\Users\\dev\\stray.md' }, ctx)).toMatchObject({ allow: false, code: 'home-root-file' });
    expect(checkAgyToolWrite('write_file', { Path: 'C:\\Users\\dev\\qed-files\\scratch\\x.txt' }, ctx)).toEqual({ allow: true });
    expect(checkAgyToolWrite('run_command', { CommandLine: 'mkdir C:\\Users\\dev\\junkdir' }, ctx)).toMatchObject({ allow: false, code: 'home-top-dir-create' });
    expect(checkAgyToolWrite('read_file', { Path: 'C:\\Users\\dev\\stray.md' }, ctx)).toEqual({ allow: true });

    // Codex approval checks
    expect(
      checkCodexApprovalWrite('item/fileChange/requestApproval', {}, [{ path: 'C:\\Users\\dev\\stray.md', kind: 'add' }], ctx),
    ).toMatchObject({ allow: false, code: 'home-root-file' });
    expect(
      checkCodexApprovalWrite('item/fileChange/requestApproval', {}, [{ path: 'C:\\Users\\dev\\qed-files\\reports\\2026-12-24_ok.md', kind: 'add' }], ctx),
    ).toEqual({ allow: true });
    expect(
      checkCodexApprovalWrite('item/commandExecution/requestApproval', { command: 'echo x > ~/bad.txt' }, undefined, ctx),
    ).toMatchObject({ allow: false, code: 'home-root-file' });
    expect(
      checkCodexApprovalWrite('item/permissions/requestApproval', { permissions: { fileSystem: { write: ['C:\\Users\\dev\\junk.txt'] } } }, undefined, ctx),
    ).toMatchObject({ allow: false, code: 'home-root-file' });

    // Codex itemChanges live watchdog (danger-full-access)
    const watch = checkCodexFileChanges(
      [
        { path: 'C:\\Users\\dev\\stray.md', kind: 'add', move: null },
        { path: 'C:\\Users\\dev\\.gitconfig', kind: 'update', move: null },
      ],
      ctx,
    );
    expect(watch.violations).toHaveLength(1);
    expect(watch.violations[0].target).toBe('C:\\Users\\dev\\stray.md');
    expect(watch.message).toContain(ctx.reportsDir);
    expect(watch.message).toContain(ctx.scratchDir);
    expect(claimsDone(watch.message!)).toBe(false);

    const cleanWatch = checkCodexFileChanges([{ path: 'C:\\Users\\dev\\qed-files\\scratch\\ok.txt', kind: 'add', move: null }], ctx);
    expect(cleanWatch.violations).toHaveLength(0);
    expect(cleanWatch.message).toBeNull();
  });

  it('renders storageRoutingRule with concrete paths and no done-marker words', () => {
    const dirs = buildHomeGuardContext({}, { home: 'C:\\Users\\dev', platform: 'win32', existsDir: () => false, existsFile: () => false });
    const rule = storageRoutingRule(dirs, true);
    expect(rule).toContain(dirs.reportsDir);
    expect(rule).toContain(dirs.scratchDir);
    expect(rule).toContain(dirs.projectsDir);
    expect(rule).toContain('≥ 3 связанных файлов');
    expect(rule).toContain('.qed/analysis/T-NNN.md');
    expect(rule).toContain('Desktop');
    expect(rule).toContain('Downloads');
    expect(claimsDone(rule)).toBe(false);
  });
});
