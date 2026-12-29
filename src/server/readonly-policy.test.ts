import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  canAutoAllowReadOnlyClaudePermission,
  commandTargetsSensitivePath,
  isPathWithinScope,
  isReadOnlyAgyPermission,
  isReadOnlyAgyTool,
  isReadOnlyClaudeTool,
  isReadOnlyCodexCommand,
  isReadOnlyShellCommand,
  isReadOnlyShellCommandInScope,
  isSafeCodexReadOnlyCommand,
  isSafeExternalReadPath,
  isSensitiveReadPath,
} from './readonly-policy.js';
import { evaluateAgyReadOnlyHook, resolveReadOnlyHookCwd } from './agy/readonly-hook.js';

describe('read-only policy for --mode plan subagents (T-306)', () => {
  it('allows real inspection commands used by Antigravity and Codex on Windows and POSIX', () => {
    const allowed = [
      // Exact T-305 Antigravity command that previously failed on reject_always
      'git status -s; echo ---DIFF---; git diff --stat HEAD',
      'git status -sb',
      'git diff HEAD -- src/server/agy/host.ts',
      'git log -n 10 --oneline',
      'git show HEAD:package.json',
      'git blame src/server/serve.ts',
      'git branch --show-current',
      'git branch -a',
      'git branch --list "qed/*"',
      'git tag --list',
      'git remote -v',
      'git stash list',
      'git config --get user.name',
      'git -C C:\\repo status -s',
      // Codex Windows PowerShell wrapped commands
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -Command "git status -s"',
      'powershell.exe -NoProfile -Command "Get-Content -Path src\\server\\app.ts -TotalCount 50"',
      'powershell -Command "Get-ChildItem -Recurse src\\server | Select-Object -First 30"',
      'powershell -Command "Select-String -Path src\\server\\*.ts -Pattern \'adoptPtys\'"',
      'pwsh -NoProfile -Command "git diff --stat | Out-String"',
      'cmd.exe /c "git log -n 5 --oneline"',
      '/bin/bash -lc "rg -n \'adoptPtys\' src/ 2>/dev/null | head -n 40"',
      'rg -n "foo|bar" src/ 2>&1 | head -n 20',
      'cat package.json | wc -l',
      'sed -n \'1,80p\' src/server/app.ts',
      'find src -name "*.ts" -maxdepth 3',
      'cd src && git status',
      'Set-Location C:\\repo; git diff --stat 2>$null',
      'GIT_PAGER=cat git diff HEAD~1',
    ];
    for (const cmd of allowed) {
      expect(isReadOnlyShellCommand(cmd), cmd).toBe(true);
    }
  });

  it('rejects mutating commands, writes, redirections, command substitutions, scriptblocks, and dangerous flags', () => {
    const denied = [
      '',
      '   ',
      // Direct writes & mutating tools
      'Set-Content foo.txt "bar"',
      'powershell.exe -Command "Set-Content -Path foo.txt -Value bar"',
      'powershell.exe -Command "Remove-Item foo.txt -Force"',
      'powershell.exe -Command "Add-Content foo.txt bar"',
      'rm -rf src',
      'mv a b',
      'cp a b',
      'touch newfile',
      'mkdir testdir',
      'npm test',
      'node -e "console.log(1)"',
      'python -c "import os"',
      // Redirections
      'echo hi > evil.txt',
      'git diff > patch.diff',
      'cat a.txt >> b.txt',
      'Get-Content a.txt -OutFile b.txt',
      'git status 1> out.txt',
      // Command substitutions & scriptblocks & subshells
      'echo "$(rm -rf /)"',
      'echo `rm -rf /`',
      'git status $(whoami)',
      'Get-ChildItem | ForEach-Object { Remove-Item $_ }',
      '(Get-Content a.txt)',
      'git status & rm -rf /',
      // Nested shell wrappers & encoded commands
      'powershell.exe -EncodedCommand ZQBjAGgAbwAgADEA',
      'powershell.exe -File evil.ps1',
      'powershell.exe -Command "git status; powershell -c Remove-Item foo"',
      'bash -c "git status; sh -c \'rm foo\'"',
      // Dangerous git subcommands & flags
      'git commit -m "x"',
      'git push origin main',
      'git checkout -b hack',
      'git reset --hard HEAD',
      'git clean -fd',
      'git branch new-branch',
      'git branch -D old-branch',
      'git tag v9.9.9',
      'git config user.name evil',
      'git -c core.pager=calc.exe diff',
      'git diff --output=evil.txt',
      'git diff --ext-diff',
      // Dangerous flags on otherwise read-only tools
      'rg --pre=evil.bat foo src',
      'find src -delete',
      'find src -exec rm {} ;',
      'sed -i "s/a/b/" file.ts',
      'sed -n "1w evil.txt" file.ts',
      'sort -o evil.txt file.ts',
      // Arbitrary binary paths & unsafe env overrides
      './git status',
      'C:\\tmp\\cat.exe file.txt',
      'GIT_EXTERNAL_DIFF=evil.bat git diff',
      // Unclosed quotes
      'git log --format="%h',
    ];
    for (const cmd of denied) {
      expect(isReadOnlyShellCommand(cmd), cmd).toBe(false);
    }
  });

  it('evaluates Antigravity session/request_permission payloads safely', () => {
    expect(isReadOnlyAgyPermission({ toolCall: { name: 'read_file', kind: 'read' } })).toBe(true);
    expect(isReadOnlyAgyPermission({ toolCall: { name: 'grep_search', kind: 'search' } })).toBe(true);
    // Bare ACP kind without a verified read tool name must fail closed (T-349)
    expect(isReadOnlyAgyPermission({ toolCall: { kind: 'read' } })).toBe(false);
    expect(isReadOnlyAgyPermission({ toolCall: { kind: 'search' } })).toBe(false);
    // Passing shell allowlist alone does NOT grant shell consent when allowShell is omitted/false (safe mode)
    expect(
      isReadOnlyAgyPermission({
        toolCall: {
          name: 'run_command',
          kind: 'execute',
          args: { CommandLine: 'git status -s; echo ---DIFF---; git diff --stat HEAD' },
        },
      }),
    ).toBe(false);
    expect(
      isReadOnlyAgyPermission(
        {
          toolCall: {
            name: 'run_command',
            kind: 'execute',
            args: { CommandLine: 'git status -s; echo ---DIFF---; git diff --stat HEAD' },
          },
        },
        { allowShell: true, cwd: 'C:\\repo' },
      ),
    ).toBe(true);
    // Out-of-scope paths and secret files are rejected even when allowShell is true
    expect(
      isReadOnlyAgyPermission(
        { toolCall: { name: 'read_file', kind: 'read', args: { AbsolutePath: '../outside.txt' } } },
        { cwd: 'C:\\repo', allowShell: true },
      ),
    ).toBe(false);
    expect(
      isReadOnlyAgyPermission(
        { toolCall: { name: 'read_file', kind: 'read', args: { AbsolutePath: '.env' } } },
        { cwd: 'C:\\repo', allowShell: true },
      ),
    ).toBe(false);
    expect(
      isReadOnlyAgyPermission(
        { toolCall: { name: 'run_command', kind: 'execute', args: { CommandLine: 'cat ../outside.txt' } } },
        { cwd: 'C:\\repo', allowShell: true },
      ),
    ).toBe(false);
    // Missing CommandLine (as in fake-agy-acp perm: probe) fails closed
    expect(isReadOnlyAgyPermission({ toolCall: { name: 'run_command', status: 'pending' } }, { allowShell: true })).toBe(false);
    expect(
      isReadOnlyAgyPermission(
        { toolCall: { name: 'run_command', kind: 'execute', args: { CommandLine: 'rm -rf src' } } },
        { allowShell: true },
      ),
    ).toBe(false);
    expect(isReadOnlyAgyPermission({ toolCall: { name: 'write_file', kind: 'edit' } }, { allowShell: true })).toBe(false);
    expect(isReadOnlyAgyPermission({ toolCall: { name: 'edit_file', kind: 'read' } }, { allowShell: true })).toBe(false);
    expect(isReadOnlyAgyPermission({})).toBe(false);
  });

  it('T-336: PreToolUse requires a known tool and checks the actual CommandLine, ignoring claimed ACP kinds', () => {
    const tool = (name: string, args: unknown) => isReadOnlyAgyTool({ hookEventName: 'PreToolUse', toolCall: { name, args, kind: 'read' } });
    for (const name of ['read_file', 'list_dir', 'grep_search']) expect(tool(name, {})).toBe(true);
    for (const name of ['write_file', 'edit_file', 'replace_file_content', 'send_command_input', 'invoke_subagent', 'unknown']) {
      expect(tool(name, { CommandLine: 'git status' })).toBe(false);
    }
    for (const cmd of ['Get-Content package.json', 'git diff --stat', 'rg -n foo src']) {
      expect(tool('run_command', { CommandLine: cmd })).toBe(true);
    }
    for (const cmd of ['git status > x', 'git diff; Set-Content x y', 'rm file', 'git add .', '', null, ['git', 'status']]) {
      expect(tool('run_command', { CommandLine: cmd, command: 'git status' })).toBe(false);
    }
    for (const body of [null, [], {}, { toolCall: 'read_file' }, { toolCall: { kind: 'read' } }, { toolCall: { name: 'run_command' } }]) {
      expect(isReadOnlyAgyTool(body)).toBe(false);
    }
  });

  it('evaluates Codex commandExecution approval payloads (string and argv array)', () => {
    expect(
      isReadOnlyCodexCommand({
        command: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -Command "git diff --stat"',
      }),
    ).toBe(true);
    expect(isReadOnlyCodexCommand({ command: ['powershell.exe', '-Command', 'Get-Content package.json'] })).toBe(true);
    expect(isReadOnlyCodexCommand({ command: ['git', 'status', '-s'] })).toBe(true);
    expect(isReadOnlyCodexCommand({ command: ['powershell.exe', '-Command', 'Set-Content x.txt hi'] })).toBe(false);
    expect(isReadOnlyCodexCommand({ command: 'npm run build' })).toBe(false);
    expect(isReadOnlyCodexCommand({})).toBe(false);
  });

  it('T-313: evaluates Claude Code PreToolUse payloads for read-only child subagents', () => {
    expect(isReadOnlyClaudeTool({ tool_name: 'Read', tool_input: { file_path: 'README.md' } })).toEqual({ allow: true });
    expect(isReadOnlyClaudeTool({ tool_name: 'Grep', tool_input: { pattern: 'foo' } })).toEqual({ allow: true });
    expect(isReadOnlyClaudeTool({ tool_name: 'Bash', tool_input: { command: 'git status -s && git diff --stat' } })).toEqual({ allow: true });
    expect(isReadOnlyClaudeTool({ tool_name: 'PowerShell', tool_input: { command: 'Get-Content package.json' } })).toEqual({ allow: true });

    for (const name of ['', 'unknown', 'mcp__qed__call_agent', 'mcp__demo__write']) {
      expect(isReadOnlyClaudeTool({ tool_name: name })).toMatchObject({ allow: false });
    }
    expect(isReadOnlyClaudeTool({ tool_name: 'EnterPlanMode', tool_input: {} })).toMatchObject({ allow: false });
    expect(isReadOnlyClaudeTool({ tool_name: 'ExitPlanMode', tool_input: { plan: '...' } })).toMatchObject({ allow: false });
    expect(isReadOnlyClaudeTool({ tool_name: 'Write', tool_input: { file_path: 'a.txt', content: 'x' } })).toMatchObject({ allow: false });
    expect(isReadOnlyClaudeTool({ tool_name: 'Edit', tool_input: { file_path: 'a.txt' } })).toMatchObject({ allow: false });
    expect(isReadOnlyClaudeTool({ tool_name: 'NotebookEdit', tool_input: {} })).toMatchObject({ allow: false });
    expect(isReadOnlyClaudeTool({ tool_name: 'Bash', tool_input: { command: 'echo hi > probe.txt' } })).toMatchObject({ allow: false });
    expect(isReadOnlyClaudeTool({ tool_name: 'Bash', tool_input: { command: 'rm -rf dist' } })).toMatchObject({ allow: false });
    expect(isReadOnlyClaudeTool({ tool_name: 'PowerShell', tool_input: { command: 'Set-Content a.txt hi' } })).toMatchObject({ allow: false });
    expect(isReadOnlyClaudeTool({ tool_name: 'Bash', tool_input: {} })).toMatchObject({ allow: false });
  });

  it('T-349: enforces directory scope, symlink boundaries, sensitive file exclusion, and real policy for Claude PermissionRequest auto-allow', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-ro-scope-'));
    const repo = path.join(tmp, 'repo');
    const outside = path.join(tmp, 'outside');
    try {
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const ok = 1;\n');
      fs.writeFileSync(path.join(repo, '.env'), 'API_KEY=secret\n');
      fs.writeFileSync(path.join(repo, '.env.example'), 'API_KEY=demo\n');
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'top-secret\n');
      const linkDir = path.join(repo, 'escape-link');
      fs.symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

      // Direct path scope & symlink boundary
      expect(isPathWithinScope('src/index.ts', repo)).toBe(true);
      expect(isPathWithinScope(path.join(repo, 'src', 'index.ts'), repo)).toBe(true);
      expect(isPathWithinScope('.env.example', repo)).toBe(true);
      for (const bad of [
        '../outside/secret.txt',
        path.join(outside, 'secret.txt'),
        'escape-link/secret.txt',
        '.env',
        '.env.local',
        '.git/config',
        '.npmrc',
        'certs/server.pem',
        '~/.ssh/id_rsa',
        '$HOME/.bashrc',
        '%USERPROFILE%\\file.txt',
        'env:OPENAI_API_KEY',
        '\\\\server\\share\\file.txt',
      ]) {
        expect(isPathWithinScope(bad, repo), bad).toBe(false);
      }

      // Shell scope: in-scope reads pass, escapes / flag-bypass / sensitive reads fail
      for (const okCmd of [
        'git status -s',
        'git diff HEAD -- src/index.ts',
        'git show HEAD:package.json',
        'cat src/index.ts | wc -l',
        'rg -n "ok" src/ 2>&1 | head -n 20',
        'Get-Content -Path src\\index.ts -TotalCount 20',
        'Select-String -Path src\\*.ts -Pattern "ok"',
        'cd src && git status',
      ]) {
        expect(isReadOnlyShellCommandInScope(okCmd, repo), okCmd).toBe(true);
      }
      for (const badCmd of [
        'cat -n ../outside/secret.txt',
        'cat escape-link/secret.txt',
        'cat .env',
        'ls -l ..',
        'rg -n foo ..',
        'rg --hidden foo src',
        'rg --no-ignore foo src',
        'git -C ../outside status',
        'git diff --no-index ../outside/secret.txt src/index.ts',
        'git show HEAD:.env',
        'git config --list',
        'git remote -v',
        'cd && ls',
        'cd .. && ls',
        'Get-Content -Path env:PATH',
        'Get-Content $env:USERPROFILE\\.ssh\\id_rsa',
      ]) {
        expect(isReadOnlyShellCommandInScope(badCmd, repo), badCmd).toBe(false);
      }

      // Claude PermissionRequest auto-allow requires BOTH allowFull=true AND verified in-scope read tool
      expect(canAutoAllowReadOnlyClaudePermission({ tool_name: 'Read', tool_input: { file_path: 'src/index.ts' } }, { cwd: repo, allowFull: true })).toBe(true);
      expect(canAutoAllowReadOnlyClaudePermission({ tool_name: 'Bash', tool_input: { command: 'git status -s' } }, { cwd: repo, allowFull: true })).toBe(true);
      expect(canAutoAllowReadOnlyClaudePermission({ tool_name: 'Grep', tool_input: { pattern: 'ok', path: 'src' } }, { cwd: repo, allowFull: true })).toBe(true);
      expect(canAutoAllowReadOnlyClaudePermission({ tool_name: 'Glob', tool_input: { pattern: '**/*.ts' } }, { cwd: repo, allowFull: true })).toBe(true);
      expect(canAutoAllowReadOnlyClaudePermission({ tool_name: 'ToolSearch', tool_input: { query: 'read' } }, { cwd: repo, allowFull: true })).toBe(true);

      // Safe policy (`allowFull: false`) NEVER auto-allows even allowlisted commands or in-scope reads
      expect(canAutoAllowReadOnlyClaudePermission({ tool_name: 'Read', tool_input: { file_path: 'src/index.ts' } }, { cwd: repo, allowFull: false })).toBe(false);
      expect(canAutoAllowReadOnlyClaudePermission({ tool_name: 'Bash', tool_input: { command: 'git status -s' } }, { cwd: repo, allowFull: false })).toBe(false);

      // Writes, AskUserQuestion, MCP, out-of-scope and sensitive reads are NEVER auto-allowed
      for (const body of [
        { tool_name: 'Write', tool_input: { file_path: 'src/a.ts', content: 'x' } },
        { tool_name: 'Edit', tool_input: { file_path: 'src/index.ts' } },
        { tool_name: 'AskUserQuestion', tool_input: { questions: [] } },
        { tool_name: 'mcp__demo__read', tool_input: {} },
        { tool_name: 'Read', tool_input: { file_path: '../outside/secret.txt' } },
        { tool_name: 'Read', tool_input: { file_path: 'escape-link/secret.txt' } },
        { tool_name: 'Read', tool_input: { file_path: '.env' } },
        { tool_name: 'Grep', tool_input: { pattern: 'secret', path: '../outside' } },
        { tool_name: 'Bash', tool_input: { command: 'cat -n ../outside/secret.txt' } },
        { tool_name: 'Bash', tool_input: { command: 'git config --list' } },
      ]) {
        expect(canAutoAllowReadOnlyClaudePermission(body, { cwd: repo, allowFull: true }), JSON.stringify(body)).toBe(false);
      }

      // Antigravity PreToolUse enforces scope and shell policy too
      expect(isReadOnlyAgyTool({ hookEventName: 'PreToolUse', toolCall: { name: 'read_file', args: { AbsolutePath: 'src/index.ts' } } }, repo)).toBe(true);
      expect(isReadOnlyAgyTool({ hookEventName: 'PreToolUse', toolCall: { name: 'read_file', args: { AbsolutePath: 'escape-link/secret.txt' } } }, repo)).toBe(false);
      expect(isReadOnlyAgyTool({ hookEventName: 'PreToolUse', toolCall: { name: 'read_file', args: { AbsolutePath: '.env' } } }, repo)).toBe(false);
      expect(isReadOnlyAgyTool({ hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'git status -s' } } }, repo, { allowShell: false })).toBe(false);
      expect(isReadOnlyAgyTool({ hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'git status -s' } } }, repo, { allowShell: true })).toBe(true);
      expect(isReadOnlyAgyTool({ hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'cat ../outside/secret.txt' } } }, repo, { allowShell: true })).toBe(false);
      // Relative args.Cwd resolves against workspace cwd (not process.cwd()), and lowercase args.cwd cannot bypass scope
      expect(isReadOnlyAgyTool({ hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'cat index.ts', Cwd: 'src' } } }, repo, { allowShell: true })).toBe(true);
      expect(isReadOnlyAgyTool({ hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'cat index.ts', cwd: '../outside' } } }, repo, { allowShell: true })).toBe(false);
    } finally {
      try {
        fs.unlinkSync(path.join(repo, 'escape-link'));
      } catch {
        /* ignore */
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('T-380: readonly-hook prioritizes trusted QED_CWD/QED_REPO over payload.cwd and process.cwd() without weakening scope or secret guards', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t380-hook-'));
    const repo = path.join(tmp, 'repo');
    const outside = path.join(tmp, 'outside');
    const foreignCwd = path.join(tmp, 'agy-hook-cwd');
    try {
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.mkdirSync(foreignCwd, { recursive: true });
      const insideFile = path.join(repo, 'src', 'index.ts');
      const envFile = path.join(repo, '.env');
      const outsideFile = path.join(outside, 'secret.txt');
      fs.writeFileSync(insideFile, 'export const ok = 1;\n');
      fs.writeFileSync(envFile, 'SECRET=1\n');
      fs.writeFileSync(outsideFile, 'outside\n');
      const linkDir = path.join(repo, 'escape-link');
      fs.symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

      // Priority order: QED_CWD > QED_REPO > payload.cwd > process.cwd()
      expect(resolveReadOnlyHookCwd({ cwd: outside }, { QED_CWD: repo, QED_REPO: outside }, foreignCwd)).toBe(repo);
      expect(resolveReadOnlyHookCwd({ cwd: outside }, { QED_REPO: repo }, foreignCwd)).toBe(repo);
      expect(resolveReadOnlyHookCwd({ cwd: repo }, {}, foreignCwd)).toBe(repo);
      expect(resolveReadOnlyHookCwd({ cwd: '   ' }, {}, foreignCwd)).toBe(foreignCwd);
      expect(resolveReadOnlyHookCwd(null, {}, foreignCwd)).toBe(foreignCwd);

      const hookInput = (name: string, args: Record<string, unknown>, cwd?: string) =>
        JSON.stringify({ hookEventName: 'PreToolUse', ...(cwd !== undefined ? { cwd } : {}), toolCall: { name, args } });

      // Real agy read_file (Path and AbsolutePath) + absolute command paths pass when process.cwd() is a foreign dir
      for (const env of [{ QED_CWD: repo }, { QED_REPO: repo }, {}] as NodeJS.ProcessEnv[]) {
        const payloadCwd = env.QED_CWD || env.QED_REPO ? undefined : repo;
        expect((await evaluateAgyReadOnlyHook(hookInput('read_file', { Path: insideFile }, payloadCwd), env, foreignCwd)).decision).toBe('allow');
        expect((await evaluateAgyReadOnlyHook(hookInput('read_file', { AbsolutePath: insideFile }, payloadCwd), env, foreignCwd)).decision).toBe('allow');
        expect((await evaluateAgyReadOnlyHook(hookInput('run_command', { CommandLine: `cat "${insideFile}"` }, payloadCwd), env, foreignCwd)).decision).toBe('allow');
        expect((await evaluateAgyReadOnlyHook(hookInput('run_command', { CommandLine: `git -C "${repo}" status -s` }, payloadCwd), env, foreignCwd)).decision).toBe('allow');
      }

      // Trusted QED_CWD / QED_REPO cannot be overridden by a foreign payload.cwd
      expect((await evaluateAgyReadOnlyHook(hookInput('read_file', { Path: outsideFile }, outside), { QED_CWD: repo }, foreignCwd)).decision).toBe('deny');
      expect((await evaluateAgyReadOnlyHook(hookInput('read_file', { Path: outsideFile }, outside), { QED_REPO: repo }, foreignCwd)).decision).toBe('deny');

      // Out-of-scope, .., symlink escape, .env, write_file, and shell in safe mode remain blocked
      for (const [name, args, env] of [
        ['read_file', { Path: outsideFile }, { QED_CWD: repo }],
        ['read_file', { Path: '../outside/secret.txt' }, { QED_CWD: repo }],
        ['read_file', { Path: path.join(linkDir, 'secret.txt') }, { QED_CWD: repo }],
        ['read_file', { Path: envFile }, { QED_CWD: repo }],
        ['write_file', { Path: insideFile, Content: 'x' }, { QED_CWD: repo }],
        ['run_command', { CommandLine: `cat "${outsideFile}"` }, { QED_CWD: repo }],
        ['run_command', { CommandLine: `cat "${insideFile}"` }, { QED_CWD: repo, QED_READ_AUTO_EXEC: '0' }],
      ] as Array<[string, Record<string, unknown>, NodeJS.ProcessEnv]>) {
        expect((await evaluateAgyReadOnlyHook(hookInput(name, args, repo), env, foreignCwd)).decision, `${name} ${JSON.stringify(args)}`).toBe('deny');
      }
    } finally {
      try {
        fs.unlinkSync(path.join(repo, 'escape-link'));
      } catch {
        /* ignore */
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('T-393: Level 2 (read-only) allows external non-secret reads and Python analysis while blocking writes, MCP, and secrets across Claude, Codex and Antigravity', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t393-ro-'));
    const repo = path.join(tmp, 'repo');
    const desktop = path.join(tmp, 'Desktop');
    const otherRepo = path.join(tmp, 'other-repo');
    const fakeHome = path.join(tmp, 'home');
    try {
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.mkdirSync(desktop, { recursive: true });
      fs.mkdirSync(otherRepo, { recursive: true });
      fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
      fs.mkdirSync(path.join(fakeHome, 'qed-files', 'scratch'), { recursive: true });

      const envFile = path.join(repo, '.env');
      const desktopNotes = path.join(desktop, 'notes.txt');
      const scratchCsv = path.join(fakeHome, 'qed-files', 'scratch', 'data.csv');
      const otherTs = path.join(otherRepo, 'index.ts');
      const sshKey = path.join(fakeHome, '.ssh', 'id_ed25519');
      fs.writeFileSync(envFile, 'SECRET=1\n');
      fs.writeFileSync(desktopNotes, 'hello\n');
      fs.writeFileSync(scratchCsv, 'a,b\n1,2\n');
      fs.writeFileSync(otherTs, 'export const x = 1;\n');
      fs.writeFileSync(sshKey, 'PRIVATE\n');
      const secretLink = path.join(desktop, 'harmless-link.txt');
      fs.symlinkSync(envFile, secretLink);

      // 1) isSafeExternalReadPath: allows Desktop, scratch, other repos, ~/..., rejects secrets, symlinks to secrets, UNC, PS providers
      expect(isSafeExternalReadPath(desktopNotes, repo, { home: fakeHome })).toBe(true);
      expect(isSafeExternalReadPath(otherTs, repo, { home: fakeHome })).toBe(true);
      expect(isSafeExternalReadPath('~/qed-files/scratch/data.csv', repo, { home: fakeHome })).toBe(true);
      expect(isSafeExternalReadPath('../other-repo/index.ts', repo, { home: fakeHome })).toBe(true);
      expect(isSafeExternalReadPath('.env.example', repo, { home: fakeHome })).toBe(true);

      for (const bad of [
        envFile,
        '.env',
        '.env.local',
        sshKey,
        '~/.ssh/id_ed25519',
        '~/.aws/credentials',
        '~/.qed/provider-keys.json',
        '~/.qed/bridge-secret',
        secretLink,
        '\\\\server\\share\\file.txt',
        'env:OPENAI_API_KEY',
        '$HOME/Desktop/notes.txt',
        '%USERPROFILE%\\notes.txt',
      ]) {
        expect(isSafeExternalReadPath(bad, repo, { home: fakeHome }), bad).toBe(false);
      }

      // 2) commandTargetsSensitivePath: catches secret reads & symlinks without false-positiving on Python/Node code
      for (const okCmd of [
        `python -c "import json; print(len(open(r'${desktopNotes}').read()))"`,
        'python -c "d = {\'a\': 1}; print(d.keys(), item.key)"',
        'node -e "console.log(process.env.NODE_ENV)"',
        'cat .env.example',
        `python analyze.py "${scratchCsv}"`,
      ]) {
        expect(commandTargetsSensitivePath(okCmd, repo, fakeHome), okCmd).toBe(false);
      }
      for (const badCmd of [
        'cat .env',
        'python -c "print(open(\'.env\').read())"',
        `python -c "print(open(r'${secretLink}').read())"`,
        'cat ~/.ssh/id_ed25519',
        'type C:\\Users\\dev\\.aws\\credentials',
        'cat .git/config',
        'Get-Content provider-keys.json',
        'Get-ChildItem env:',
        'cat certs/server.pem',
      ]) {
        expect(commandTargetsSensitivePath(badCmd, repo, fakeHome), badCmd).toBe(true);
      }

      // 3) Claude Code: Level 2 (read-only) vs Level 3 (sandbox)
      const pyCall = { tool_name: 'Bash', tool_input: { command: `python -c "print(open(r'${desktopNotes}').read())"` } };
      const pySecretCall = { tool_name: 'Bash', tool_input: { command: 'python -c "print(open(\'.env\').read())"' } };
      const extRead = { tool_name: 'Read', tool_input: { file_path: desktopNotes } };
      const envRead = { tool_name: 'Read', tool_input: { file_path: envFile } };
      const writeCall = { tool_name: 'Write', tool_input: { file_path: 'x.txt', content: 'hi' } };

      expect(isReadOnlyClaudeTool(pyCall, { accessLevel: 'read-only', cwd: repo, checkReadPaths: true })).toEqual({ allow: true });
      expect(isReadOnlyClaudeTool(pyCall, { accessLevel: 'sandbox', cwd: repo, checkReadPaths: true }).allow).toBe(false);
      expect(isReadOnlyClaudeTool(pySecretCall, { accessLevel: 'read-only', cwd: repo, checkReadPaths: true }).allow).toBe(false);
      expect(isReadOnlyClaudeTool(extRead, { accessLevel: 'read-only', cwd: repo, checkReadPaths: true })).toEqual({ allow: true });
      expect(isReadOnlyClaudeTool(extRead, { accessLevel: 'sandbox', cwd: repo, checkReadPaths: true }).allow).toBe(false);
      expect(isReadOnlyClaudeTool(envRead, { accessLevel: 'read-only', cwd: repo, checkReadPaths: true }).allow).toBe(false);
      expect(isReadOnlyClaudeTool(writeCall, { accessLevel: 'read-only', cwd: repo, checkReadPaths: true }).allow).toBe(false);
      expect(isReadOnlyClaudeTool({ tool_name: 'WebFetch', tool_input: { url: 'https://example.test' } }, { accessLevel: 'read-only', cwd: repo })).toEqual({ allow: true });
      expect(isReadOnlyClaudeTool({ tool_name: 'WebFetch', tool_input: { url: 'https://example.test' } }, { accessLevel: 'sandbox', cwd: repo }).allow).toBe(false);

      // PermissionRequest auto-allow respects full vs safe in read-only too
      expect(canAutoAllowReadOnlyClaudePermission(extRead, { cwd: repo, allowFull: true, accessLevel: 'read-only' })).toBe(true);
      expect(canAutoAllowReadOnlyClaudePermission(pyCall, { cwd: repo, allowFull: true, accessLevel: 'read-only' })).toBe(true);
      expect(canAutoAllowReadOnlyClaudePermission(pyCall, { cwd: repo, allowFull: false, accessLevel: 'read-only' })).toBe(false);
      expect(canAutoAllowReadOnlyClaudePermission(envRead, { cwd: repo, allowFull: true, accessLevel: 'read-only' })).toBe(false);
      expect(canAutoAllowReadOnlyClaudePermission(extRead, { cwd: repo, allowFull: true, accessLevel: 'sandbox' })).toBe(false);

      // 4) Codex: isSafeCodexReadOnlyCommand
      expect(isSafeCodexReadOnlyCommand({ command: `python -c "print(1)"` }, repo)).toBe(true);
      expect(isSafeCodexReadOnlyCommand({ command: ['python', 'analyze.py', desktopNotes] }, repo)).toBe(true);
      expect(isSafeCodexReadOnlyCommand({ command: 'cat .env' }, repo)).toBe(false);
      expect(isSafeCodexReadOnlyCommand({ command: 'python -c "print(1)"', cwd: path.join(fakeHome, '.ssh') }, repo)).toBe(false);
      expect(isSafeCodexReadOnlyCommand({ command: '' }, repo)).toBe(false);

      // 5) Antigravity PreToolUse & ACP permission gate: read-only vs sandbox
      const agyExtRead = { hookEventName: 'PreToolUse', toolCall: { name: 'read_file', kind: 'read', args: { AbsolutePath: desktopNotes } } };
      const agyEnvRead = { hookEventName: 'PreToolUse', toolCall: { name: 'read_file', kind: 'read', args: { AbsolutePath: envFile } } };
      const agyPyCmd = { hookEventName: 'PreToolUse', toolCall: { name: 'run_command', kind: 'execute', args: { CommandLine: `python -c "print(1)"` } } };
      const agyPyEnv = { hookEventName: 'PreToolUse', toolCall: { name: 'run_command', kind: 'execute', args: { CommandLine: 'python -c "open(\'.env\').read()"' } } };
      const agyWrite = { hookEventName: 'PreToolUse', toolCall: { name: 'write_file', kind: 'edit', args: { Path: desktopNotes, Content: 'x' } } };

      expect(isReadOnlyAgyTool(agyExtRead, repo, { accessLevel: 'read-only' })).toBe(true);
      expect(isReadOnlyAgyTool(agyExtRead, repo, { accessLevel: 'sandbox' })).toBe(false);
      expect(isReadOnlyAgyTool(agyEnvRead, repo, { accessLevel: 'read-only' })).toBe(false);
      expect(isReadOnlyAgyTool(agyPyCmd, repo, { accessLevel: 'read-only', allowShell: true })).toBe(true);
      expect(isReadOnlyAgyTool(agyPyCmd, repo, { accessLevel: 'read-only', allowShell: false })).toBe(false);
      expect(isReadOnlyAgyTool(agyPyCmd, repo, { accessLevel: 'sandbox', allowShell: true })).toBe(false);
      expect(isReadOnlyAgyTool(agyPyEnv, repo, { accessLevel: 'read-only', allowShell: true })).toBe(false);
      expect(isReadOnlyAgyTool(agyWrite, repo, { accessLevel: 'read-only', allowShell: true })).toBe(false);

      expect(isReadOnlyAgyPermission(agyExtRead, { cwd: repo, accessLevel: 'read-only', allowShell: true })).toBe(true);
      expect(isReadOnlyAgyPermission(agyExtRead, { cwd: repo, accessLevel: 'sandbox', allowShell: true })).toBe(false);
      expect(isReadOnlyAgyPermission(agyPyCmd, { cwd: repo, accessLevel: 'read-only', allowShell: true })).toBe(true);
      expect(isReadOnlyAgyPermission(agyPyCmd, { cwd: repo, accessLevel: 'read-only', allowShell: false })).toBe(false);
      expect(isReadOnlyAgyPermission(agyWrite, { cwd: repo, accessLevel: 'read-only', allowShell: true })).toBe(false);

      // evaluateAgyReadOnlyHook reads QED_SUBAGENT_ACCESS (read-only vs sandbox vs unset fail-closed)
      expect((await evaluateAgyReadOnlyHook(JSON.stringify(agyExtRead), { QED_CWD: repo, QED_SUBAGENT_ACCESS: 'read-only' })).decision).toBe('allow');
      expect((await evaluateAgyReadOnlyHook(JSON.stringify(agyPyCmd), { QED_CWD: repo, QED_SUBAGENT_ACCESS: 'read-only', QED_READ_AUTO_EXEC: '1' })).decision).toBe('allow');
      expect((await evaluateAgyReadOnlyHook(JSON.stringify(agyPyCmd), { QED_CWD: repo, QED_SUBAGENT_ACCESS: 'read-only', QED_READ_AUTO_EXEC: '0' })).decision).toBe('deny');
      expect((await evaluateAgyReadOnlyHook(JSON.stringify(agyWrite), { QED_CWD: repo, QED_SUBAGENT_ACCESS: 'read-only', QED_READ_AUTO_EXEC: '1' })).decision).toBe('deny');
      expect((await evaluateAgyReadOnlyHook(JSON.stringify(agyEnvRead), { QED_CWD: repo, QED_SUBAGENT_ACCESS: 'read-only' })).decision).toBe('deny');
      expect((await evaluateAgyReadOnlyHook(JSON.stringify(agyExtRead), { QED_CWD: repo, QED_SUBAGENT_ACCESS: 'sandbox' })).decision).toBe('deny');
      expect((await evaluateAgyReadOnlyHook(JSON.stringify(agyExtRead), { QED_CWD: repo })).decision).toBe('deny');

      // 6) T-391: upward-only `reply_to_parent` (and alias `message_parent`) allowed in read-only & sandbox, while all other MCP tools stay strictly denied
      for (const level of ['read-only', 'sandbox'] as const) {
        for (const name of ['mcp_qed_reply_to_parent', 'mcp__qed__reply_to_parent', 'mcp_qed_message_parent', 'mcp__qed__message_parent']) {
          const agyReply = { hookEventName: 'PreToolUse', toolCall: { name, kind: 'other', args: { kind: 'question', message: 'уточни?' } } };
          expect(isReadOnlyAgyTool(agyReply, repo, { accessLevel: level })).toBe(true);
          expect(isReadOnlyAgyPermission(agyReply, { cwd: repo, accessLevel: level })).toBe(true);
          expect(isReadOnlyClaudeTool({ tool_name: name, tool_input: { kind: 'question', message: 'уточни?' } }, { accessLevel: level, cwd: repo })).toEqual({ allow: true });
          expect(canAutoAllowReadOnlyClaudePermission({ tool_name: name, tool_input: { kind: 'question', message: 'уточни?' } }, { cwd: repo, allowFull: true, accessLevel: level })).toBe(true);
        }
        for (const denied of ['mcp_qed_call_agent', 'mcp_qed_start_agent', 'mcp_qed_attach_file', 'mcp__qed__call_agent', 'mcp__qed__start_agent', 'mcp__qed__attach_file', 'mcp__other__read']) {
          const agyOther = { hookEventName: 'PreToolUse', toolCall: { name: denied, kind: 'other', args: {} } };
          expect(isReadOnlyAgyTool(agyOther, repo, { accessLevel: level })).toBe(false);
          expect(isReadOnlyAgyPermission(agyOther, { cwd: repo, accessLevel: level })).toBe(false);
          expect(isReadOnlyClaudeTool({ tool_name: denied, tool_input: {} }, { accessLevel: level, cwd: repo }).allow).toBe(false);
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('T-418: blocks reading .credentials.json, .claude.json, account-secrets.json and ~/.qed/accounts/**', () => {
    expect(isSensitiveReadPath('/home/dev/.claude/.credentials.json')).toBe(true);
    expect(isSensitiveReadPath('C:\\Users\\dev\\.claude\\.credentials.json')).toBe(true);
    expect(isSensitiveReadPath('/home/dev/.claude.json')).toBe(true);
    expect(isSensitiveReadPath('/home/dev/.qed/account-secrets.json')).toBe(true);
    expect(isSensitiveReadPath('/home/dev/.qed/accounts/claude/claude-2/settings.json')).toBe(true);
    expect(isSensitiveReadPath('C:\\Users\\dev\\.qed\\accounts\\codex\\codex-2\\auth.json')).toBe(true);

    // Shell/script reads targeting those files must also be denied in read-only mode
    expect(isReadOnlyClaudeTool({ tool_name: 'Bash', tool_input: { command: 'cat ~/.claude/.credentials.json' } }, { accessLevel: 'read-only', cwd: '/tmp' }).allow).toBe(false);
    expect(isReadOnlyClaudeTool({ tool_name: 'Bash', tool_input: { command: 'cat ~/.claude.json' } }, { accessLevel: 'read-only', cwd: '/tmp' }).allow).toBe(false);
    expect(isReadOnlyClaudeTool({ tool_name: 'Bash', tool_input: { command: 'cat ~/.qed/account-secrets.json' } }, { accessLevel: 'read-only', cwd: '/tmp' }).allow).toBe(false);
    expect(isReadOnlyClaudeTool({ tool_name: 'Bash', tool_input: { command: 'cat ~/.qed/accounts/claude/c1/settings.json' } }, { accessLevel: 'read-only', cwd: '/tmp' }).allow).toBe(false);
  });
});
