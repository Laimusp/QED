import fs from 'node:fs';
import { exec } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHAT_SESSION_HEADER, ROUTES } from '../../shared/api.js';
import { agyMainConfig, agyMainData, agySubagentHome } from '../../shared/agypaths.js';
import { PACKAGE_ROOT } from '../../shared/self.js';
import {
  PROFILE_CACHE_TTL_MS,
  clearProfileCache,
  dropServerProfile,
  dropSubagentProfile,
  mcpOwnerHomeEnv,
  prepareMainProfile,
  prepareMainProfileSerialized,
  prepareServerProfile,
  prepareSubagentProfile,
  prepareTerminalHome,
  pruneDisabledAgySkills,
  pruneSubagentProfiles,
  requireReadOnlyHooks,
  restoreMcpHomeEnv,
  skillBody,
} from './profile.js';

describe('Antigravity profile serialization, cache and subagent isolation (T-275)', () => {
  let tmp: string;
  let qedHomeDir: string;
  let ownerGemini: string;
  let qedSkills: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    clearProfileCache();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agy-profile-'));
    qedHomeDir = path.join(tmp, 'qed-home');
    ownerGemini = path.join(tmp, 'owner-gemini');
    qedSkills = path.join(tmp, 'qed-skills');
    env = { ...process.env, QED_HOME: qedHomeDir };
    fs.mkdirSync(path.join(qedSkills, 'qed-agent'), { recursive: true });
    fs.writeFileSync(path.join(qedSkills, 'qed-agent', 'SKILL.md'), '---\nname: qed-agent\ndescription: test\n---\n# Agent\n');
    fs.mkdirSync(path.join(ownerGemini, 'config'), { recursive: true });
    fs.writeFileSync(path.join(ownerGemini, 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { demo: { command: 'node' } } }));
  });

  afterEach(() => {
    clearProfileCache();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('prepareMainProfile caches skills within TTL, preserves unchanged settings, and refreshes after TTL', () => {
    let clock = 1_000_000;
    const cwd1 = path.join(tmp, 'proj-1');
    const cwd2 = path.join(tmp, 'proj-2');
    fs.mkdirSync(cwd1, { recursive: true });
    fs.mkdirSync(cwd2, { recursive: true });

    const r1 = prepareMainProfile({ cwd: cwd1, ownerGemini, qedSkills, env, now: () => clock });
    expect(r1.skills).toEqual(['qed-agent']);
    const skillPath = path.join(agyMainConfig(env), 'skills', 'qed-agent', 'SKILL.md');
    const mtime1 = fs.statSync(skillPath).mtimeMs;

    // Modify source skill while within TTL → cached call skips re-syncing skills
    fs.writeFileSync(path.join(qedSkills, 'qed-agent', 'SKILL.md'), '---\nname: qed-agent\ndescription: updated\n---\n# Agent v2\n');
    clock += 5_000;
    const r2 = prepareMainProfile({ cwd: cwd1, ownerGemini, qedSkills, env, now: () => clock });
    expect(r2.skills).toEqual(['qed-agent']);
    expect(fs.readFileSync(skillPath, 'utf8')).toContain('# Agent\n');
    expect(fs.statSync(skillPath).mtimeMs).toBe(mtime1);

    // Different cwd within TTL → only updates trustedWorkspaces in settings.json without re-syncing skills
    const r3 = prepareMainProfile({ cwd: cwd2, ownerGemini, qedSkills, env, now: () => clock });
    expect(r3.skills).toEqual(['qed-agent']);
    const settings = JSON.parse(fs.readFileSync(path.join(agyMainData(env), 'settings.json'), 'utf8')) as { trustedWorkspaces: string[] };
    expect(settings.trustedWorkspaces).toEqual(expect.arrayContaining([cwd1, cwd2]));
    expect(fs.readFileSync(skillPath, 'utf8')).toContain('# Agent\n');

    // Past TTL → full refresh picks up updated skill
    clock += PROFILE_CACHE_TTL_MS + 1;
    prepareMainProfile({ cwd: cwd2, ownerGemini, qedSkills, env, now: () => clock });
    expect(fs.readFileSync(skillPath, 'utf8')).toContain('# Agent v2');
  });

  it('prepareMainProfileSerialized handles concurrent starts without file write races and trusts every cwd', async () => {
    const cwds = Array.from({ length: 6 }, (_, i) => {
      const d = path.join(tmp, `w-${i}`);
      fs.mkdirSync(d, { recursive: true });
      return d;
    });
    const logs: string[] = [];
    const results = await Promise.all(
      cwds.map((cwd) => prepareMainProfileSerialized({ cwd, ownerGemini, qedSkills, env, log: (l) => logs.push(l) })),
    );
    expect(results).toHaveLength(6);
    expect(logs).toEqual([]);
    const settings = JSON.parse(fs.readFileSync(path.join(agyMainData(env), 'settings.json'), 'utf8')) as { trustedWorkspaces: string[] };
    for (const cwd of cwds) expect(settings.trustedWorkspaces).toContain(cwd);
  });

  it('prepareSubagentProfile isolates each child profile with linked skills; dropSubagentProfile leaves agy-main skills intact', async () => {
    const cwd = path.join(tmp, 'proj');
    fs.mkdirSync(cwd, { recursive: true });
    const [p1, p2, p3] = await Promise.all([
      prepareSubagentProfile('sub-1', { cwd, ownerGemini, qedSkills, env }),
      prepareSubagentProfile('sub-2', { cwd, ownerGemini, qedSkills, env }),
      prepareSubagentProfile('sub-3', { cwd, ownerGemini, qedSkills, env }),
    ]);

    expect(new Set([p1.geminiDir, p2.geminiDir, p3.geminiDir]).size).toBe(3);
    for (const p of [p1, p2, p3]) {
      expect(fs.existsSync(path.join(p.dataDir, 'settings.json'))).toBe(true);
      expect(fs.existsSync(path.join(p.dataDir, 'cache', 'onboarding.json'))).toBe(true);
      expect(fs.existsSync(path.join(p.geminiDir, 'config', 'config.json'))).toBe(true);
      expect(fs.existsSync(path.join(p.geminiDir, 'config', 'mcp_config.json'))).toBe(true);
      expect(fs.existsSync(path.join(p.geminiDir, 'config', 'skills', 'qed-agent', 'SKILL.md'))).toBe(true);
    }

    // Dropping child profile removes its folder cleanly and NEVER touches agy-main's skills
    dropSubagentProfile('sub-1', env);
    expect(fs.existsSync(agySubagentHome('sub-1', env))).toBe(false);
    expect(fs.existsSync(path.join(agyMainConfig(env), 'skills', 'qed-agent', 'SKILL.md'))).toBe(true);

    // Pruning removes stale non-live profiles and keeps live ones
    const futureNow = Date.now() + 25 * 60 * 60 * 1000;
    pruneSubagentProfiles(new Set(['sub-2']), env, 24 * 60 * 60 * 1000, futureNow);
    expect(fs.existsSync(agySubagentHome('sub-2', env))).toBe(true);
    expect(fs.existsSync(agySubagentHome('sub-3', env))).toBe(false);
    expect(fs.existsSync(path.join(agyMainConfig(env), 'skills', 'qed-agent', 'SKILL.md'))).toBe(true);
  });

  it('drops all previously granted full permissions even on a cache hit', () => {
    const o = { cwd: tmp, ownerGemini, qedSkills, env };
    const settings = () => JSON.parse(fs.readFileSync(path.join(agyMainData(env), 'settings.json'), 'utf8'));
    const config = () => JSON.parse(fs.readFileSync(path.join(agyMainConfig(env), 'config.json'), 'utf8')).userSettings;
    prepareMainProfile({ ...o, fullAccess: true });
    expect(settings().toolPermission).toBe('always-proceed');
    expect(config().permissionPreset).toBe('AGENT_PERMISSION_PRESET_TURBO');
    prepareMainProfile(o);
    expect(settings().toolPermission).toBeUndefined();
    expect(settings().allowNonWorkspaceAccess).toBe(false);
    expect(config().enableTerminalSandbox).toBe(true);
    expect(config().autoExecutionPolicy).toBe('CASCADE_COMMANDS_AUTO_EXECUTION_OFF');
  });

  it('T-279 H1: readOnly subagent profile omits always-proceed/TURBO/EAGER and disables non-workspace access', async () => {
    const cwd = path.join(tmp, 'proj-ro');
    fs.mkdirSync(cwd, { recursive: true });
    const ro = await prepareSubagentProfile('sub-ro', { cwd, ownerGemini, qedSkills, env, readOnly: true });
    const settings = JSON.parse(fs.readFileSync(path.join(ro.dataDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
    const cfg = JSON.parse(fs.readFileSync(path.join(ro.geminiDir, 'config', 'config.json'), 'utf8')) as { userSettings: Record<string, unknown> };
    expect(settings.toolPermission).toBeUndefined();
    expect(settings.allowNonWorkspaceAccess).toBe(false);
    expect(cfg.userSettings.permissionPreset).toBe('AGENT_PERMISSION_PRESET_REQUEST_REVIEW');
    expect(cfg.userSettings.autoExecutionPolicy).toBe('CASCADE_COMMANDS_AUTO_EXECUTION_OFF');
    expect(cfg.userSettings.nonWorkspaceFileAccessPolicy).toBe('AGENT_SETTING_POLICY_DENY');
    expect(cfg.userSettings.enableTerminalSandbox).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(ro.geminiDir, 'config', 'mcp_config.json'), 'utf8'))).toEqual({ mcpServers: {} });
  });

  it('T-336: the installed PreToolUse command gates each tool independently, including malformed input and a missing runner', async () => {
    const opts = { cwd: tmp, ownerGemini, qedSkills, env };
    const { geminiDir } = await prepareSubagentProfile('reader', { ...opts, readOnly: true });
    const cwd = path.join(geminiDir, 'config');
    const file = path.join(cwd, 'hooks.json');
    const gate = JSON.parse(fs.readFileSync(file, 'utf8'))['qed-readonly'].PreToolUse;
    expect(gate).toMatchObject([{ matcher: '*', hooks: [{ type: 'command' }] }]);
    const command: string = gate[0].hooks[0].command;
    const run = (input: string, cmd = command, extraEnv?: NodeJS.ProcessEnv) => new Promise<string>((resolve, reject) => {
      const child = exec(cmd, { cwd, env: extraEnv ? { ...process.env, ...extraEnv } : process.env, encoding: 'utf8', windowsHide: true, timeout: 20_000 }, (err, stdout) => err ? reject(err) : resolve(stdout));
      child.stdin!.end(input);
    });
    const call = (name: string, args = {}, extraEnv?: NodeJS.ProcessEnv) => run(JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name, args } }), command, extraEnv);
    const batch = await Promise.all([
      call('run_command', { CommandLine: 'Get-ChildItem | Where-Object { $_.Name }' }),
      call('read_file', { AbsolutePath: 'package.json' }),
      call('write_file', { TargetFile: 'blocked' }),
      call('run_command', { CommandLine: 'git status -s' }),
      run('{bad'),
      call('read_file', { AbsolutePath: '../outside.txt' }, { QED_CWD: cwd }),
      call('read_file', { AbsolutePath: '.env' }, { QED_CWD: cwd }),
      call('run_command', { CommandLine: 'git status -s' }, { QED_CWD: cwd, QED_READ_AUTO_EXEC: '0' }),
    ]);
    expect(batch.map(raw => JSON.parse(raw).decision)).toEqual(['deny', 'allow', 'deny', 'allow', 'deny', 'deny', 'deny', 'deny']);
    expect(JSON.parse(batch[0]).reason).toMatch(/read_file.*\{ \}/);
    const broken = command.replace(/readonly-hook\.(js|ts)/, 'missing-hook.$1');
    expect(broken).not.toBe(command);
    expect(JSON.parse(await run('{}', broken))).toMatchObject({ decision: 'deny' });
    const mainHooks = JSON.parse(fs.readFileSync(path.join(agyMainConfig(env), 'hooks.json'), 'utf8'));
    expect(mainHooks['qed-readonly']).toBeUndefined();
    expect(mainHooks['qed-subagent-delivery'].PreToolUse).toMatchObject([{ matcher: 'invoke_subagent|send_message|swarm', hooks: [{ type: 'command' }] }]);
    await prepareSubagentProfile('reader', opts);
    const nonRoHooks = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(nonRoHooks['qed-readonly']).toBeUndefined();
    expect(nonRoHooks['qed-subagent-delivery'].PreToolUse).toMatchObject([{ matcher: 'invoke_subagent|send_message|swarm', hooks: [{ type: 'command' }] }]);
    expect(JSON.parse(fs.readFileSync(path.join(cwd, 'mcp_config.json'), 'utf8')).mcpServers.demo).toBeDefined();
    fs.rmSync(file, { force: true });
    fs.mkdirSync(file);
    await expect(prepareSubagentProfile('reader', { ...opts, readOnly: true })).rejects.toThrow();
  }, 45_000);

  it('T-380: installed readonly-hook allows in-scope read_file and absolute paths when hook process.cwd() differs from workspace while still blocking escapes and .env', async () => {
    const repo = path.join(tmp, 'workspace-380');
    const outside = path.join(tmp, 'outside-380');
    const foreignHookCwd = path.join(tmp, 'foreign-hook-cwd');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(foreignHookCwd, { recursive: true });
    const insideFile = path.join(repo, 'src', 'app.ts');
    const envFile = path.join(repo, '.env');
    const outsideFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(insideFile, 'export const v = 1;\n');
    fs.writeFileSync(envFile, 'TOKEN=secret\n');
    fs.writeFileSync(outsideFile, 'outside\n');
    const linkDir = path.join(repo, 'escape-link');
    fs.symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

    const { geminiDir } = await prepareSubagentProfile('reader-380', { cwd: repo, ownerGemini, qedSkills, env, readOnly: true });
    const command: string = JSON.parse(fs.readFileSync(path.join(geminiDir, 'config', 'hooks.json'), 'utf8'))['qed-readonly'].PreToolUse[0].hooks[0].command;

    const run = (payload: Record<string, unknown>, extraEnv: NodeJS.ProcessEnv) =>
      new Promise<{ decision?: string; reason?: string }>((resolve, reject) => {
        const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
        delete cleanEnv.QED_CWD;
        delete cleanEnv.QED_REPO;
        delete cleanEnv.QED_READ_AUTO_EXEC;
        const child = exec(
          command,
          { cwd: foreignHookCwd, env: { ...cleanEnv, ...extraEnv }, encoding: 'utf8', windowsHide: true, timeout: 20_000 },
          (err, stdout) => (err ? reject(err) : resolve(JSON.parse(stdout) as { decision?: string; reason?: string })),
        );
        child.stdin!.end(JSON.stringify({ hookEventName: 'PreToolUse', ...payload }));
      });

    const results = await Promise.all([
      // Live QED_CWD env allows read_file (Path / AbsolutePath) & in-scope absolute command even from foreignHookCwd
      run({ cwd: repo, toolCall: { name: 'read_file', args: { Path: insideFile } } }, { QED_CWD: repo, QED_REPO: repo }),
      run({ toolCall: { name: 'read_file', args: { AbsolutePath: insideFile } } }, { QED_CWD: repo }),
      run({ cwd: repo, toolCall: { name: 'run_command', args: { CommandLine: `cat "${insideFile}"` } } }, { QED_CWD: repo }),
      // QED_REPO fallback & payload.cwd fallback both allow in-scope read_file from foreignHookCwd
      run({ toolCall: { name: 'read_file', args: { Path: insideFile } } }, { QED_REPO: repo }),
      run({ cwd: repo, toolCall: { name: 'read_file', args: { Path: insideFile } } }, {}),
      // Trusted QED_CWD blocks spoofed payload.cwd pointing outside workspace
      run({ cwd: outside, toolCall: { name: 'read_file', args: { Path: outsideFile } } }, { QED_CWD: repo }),
      // Out-of-scope, .., symlink escape, .env, write_file, and shell with QED_READ_AUTO_EXEC=0 stay denied
      run({ cwd: repo, toolCall: { name: 'read_file', args: { Path: outsideFile } } }, { QED_CWD: repo }),
      run({ cwd: repo, toolCall: { name: 'read_file', args: { Path: '../outside-380/secret.txt' } } }, { QED_CWD: repo }),
      run({ cwd: repo, toolCall: { name: 'read_file', args: { Path: path.join(linkDir, 'secret.txt') } } }, { QED_CWD: repo }),
      run({ cwd: repo, toolCall: { name: 'read_file', args: { Path: envFile } } }, { QED_CWD: repo }),
      run({ cwd: repo, toolCall: { name: 'write_file', args: { Path: insideFile, Content: 'hack' } } }, { QED_CWD: repo }),
      run({ cwd: repo, toolCall: { name: 'run_command', args: { CommandLine: `cat "${insideFile}"` } } }, { QED_CWD: repo, QED_READ_AUTO_EXEC: '0' }),
    ]);

    expect(results.map((r) => r.decision)).toEqual([
      'allow',
      'allow',
      'allow',
      'allow',
      'allow',
      'deny',
      'deny',
      'deny',
      'deny',
      'deny',
      'deny',
      'deny',
    ]);
  }, 45_000);

  it('T-296: prepareMainProfile syncs shipped qed-visual skill directly (<= 24 KB, no FULL.md) together with its HTML templates', () => {
    const cwd = path.join(tmp, 'proj-visual');
    fs.mkdirSync(cwd, { recursive: true });
    const shipped = path.join(PACKAGE_ROOT, 'skills');
    const res = prepareMainProfile({ cwd, ownerGemini, qedSkills: shipped, env, force: true });
    expect(res.skills).toContain('qed-visual');
    const dst = path.join(agyMainConfig(env), 'skills', 'qed-visual');
    expect(fs.readFileSync(path.join(dst, 'SKILL.md'), 'utf8')).toContain('name: qed-visual');
    expect(fs.existsSync(path.join(dst, 'FULL.md'))).toBe(false);
    for (const tpl of ['conveyor.html', 'tour.html', 'project-map.html']) {
      expect(fs.existsSync(path.join(dst, 'templates', tpl))).toBe(true);
    }
  });

  it('T-351: prepareMainProfile filters disabled optional skills, protects core skills, invalidates cache cleanly, and restores on re-enable', () => {
    const cwd = path.join(tmp, 'proj-disabled-skills');
    fs.mkdirSync(cwd, { recursive: true });
    const shipped = path.join(PACKAGE_ROOT, 'skills');
    const dstSkills = path.join(agyMainConfig(env), 'skills');

    // Initial sync: qed-visual is present
    const full = prepareMainProfile({ cwd, ownerGemini, qedSkills: shipped, env, force: true });
    expect(full.skills).toContain('qed-visual');
    expect(fs.existsSync(path.join(dstSkills, 'qed-visual', 'SKILL.md'))).toBe(true);

    // Disable qed-visual without force: distinct disabledSkills bypasses stale cache entry and deletes qed-visual from agy-main
    const disabled = prepareMainProfile({ cwd, ownerGemini, qedSkills: shipped, env, disabledSkills: ['qed-visual'] });
    expect(disabled.skills).not.toContain('qed-visual');
    expect(disabled.skills).toContain('qed-task');
    expect(fs.existsSync(path.join(dstSkills, 'qed-visual'))).toBe(false);
    // Original shipped skills/ files stay intact
    expect(fs.existsSync(path.join(shipped, 'qed-visual', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(shipped, 'qed-visual', 'templates', 'report.html'))).toBe(true);

    // Core skills cannot be disabled even if forced through the type boundary
    const coreAttempt = prepareMainProfile({ cwd, ownerGemini, qedSkills: shipped, env, disabledSkills: ['qed-task' as never], force: true });
    expect(coreAttempt.skills).toContain('qed-task');

    // clearProfileCache() + re-enable brings qed-visual and its templates back immediately
    clearProfileCache();
    const restored = prepareMainProfile({ cwd, ownerGemini, qedSkills: shipped, env, disabledSkills: [] });
    expect(restored.skills).toContain('qed-visual');
    expect(fs.existsSync(path.join(dstSkills, 'qed-visual', 'templates', 'conveyor.html'))).toBe(true);
  });

  it('filters the copied MCP list by explicit settings only, including after a cache hit', async () => {
    const cwd = path.join(tmp, 'proj-mcp');
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(
      path.join(ownerGemini, 'config', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          codex: { command: 'node', args: ['codex.js'] },
          antigravity: { command: 'node', args: ['agy.js'] },
          OpenCode: { command: 'node', args: ['opencode.js'] },
          'doc-tools': { command: 'node', args: ['sci.js'] },
          sample: { command: 'node', args: ['zd.js'] },
        },
      }),
    );

    prepareMainProfile({ cwd, ownerGemini, qedSkills, env, force: true });
    const mainCfg = JSON.parse(fs.readFileSync(path.join(agyMainConfig(env), 'mcp_config.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(mainCfg.mcpServers).sort()).toEqual(['OpenCode', 'antigravity', 'codex', 'doc-tools', 'sample']);
    const blockedMcps = ['sample', 'opencode'];
    prepareMainProfile({ cwd, ownerGemini, qedSkills, env, blockedMcps });
    const filtered = JSON.parse(fs.readFileSync(path.join(agyMainConfig(env), 'mcp_config.json'), 'utf8'));
    expect(Object.keys(filtered.mcpServers).sort()).toEqual(['antigravity', 'codex', 'doc-tools']);

    const sub = await prepareSubagentProfile('sub-mcp', { cwd, ownerGemini, qedSkills, env, blockedMcps });
    const subCfg = JSON.parse(fs.readFileSync(path.join(sub.geminiDir, 'config', 'mcp_config.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(subCfg.mcpServers).sort()).toEqual(['antigravity', 'codex', 'doc-tools']);
    expect(JSON.parse(fs.readFileSync(path.join(ownerGemini, 'config', 'mcp_config.json'), 'utf8'))).toEqual(mainCfg);
  });

  it('T-334: prepareServerProfile restores owner USERPROFILE for local stdio MCP servers while keeping explicit settings, remote MCPs, and agy isolation', async () => {
    const cwd = path.join(tmp, 'proj-server-mcp');
    const ownerProfile = path.join(tmp, 'owner-home');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(ownerProfile, { recursive: true });
    const ownerConfig = {
      mcpServers: {
        zendriver: {
          command: 'uv',
          args: ['--directory', path.join(ownerProfile, 'zendriver-mcp'), 'run', 'zendriver-mcp'],
          env: { ZD_MCP_HEADLESS: '0', ZD_MCP_PROFILE: path.join(ownerProfile, 'chrome-prof') },
        },
        'custom-home': {
          command: 'node',
          args: ['custom.js'],
          env: { ...(process.platform === 'win32' ? { userprofile: 'D:\\custom-user' } : { HOME: '/custom-home' }), FLAG: '1' },
        },
        helper: {
          command: 'node',
          args: ['helper.js'],
        },
        remote: {
          serverUrl: 'http://127.0.0.1:9999/mcp',
        },
        blocked: {
          command: 'node',
          args: ['blocked.js'],
        },
      },
    };
    const ownerFile = path.join(ownerGemini, 'config', 'mcp_config.json');
    fs.writeFileSync(ownerFile, JSON.stringify(ownerConfig, null, 2));

    const serverEnv: NodeJS.ProcessEnv = {
      ...env,
      USERPROFILE: ownerProfile,
      ...(process.platform !== 'win32' ? { HOME: ownerProfile } : {}),
    };
    const serverHome = await prepareServerProfile('sess-334', 4242, {
      cwd,
      ownerGemini,
      qedSkills,
      env: serverEnv,
      blockedMcps: ['blocked'],
    });
    try {
      expect(serverHome).not.toBe(ownerProfile);
      const written = JSON.parse(fs.readFileSync(path.join(serverHome, '.gemini', 'config', 'mcp_config.json'), 'utf8')) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      expect(Object.keys(written.mcpServers).sort()).toEqual(['custom-home', 'helper', 'qed', 'remote', 'zendriver']);
      const zd = written.mcpServers.zendriver;
      expect(zd.command).toBe('uv');
      expect(zd.args).toEqual(ownerConfig.mcpServers.zendriver.args);
      expect(zd.env).toMatchObject({
        ZD_MCP_HEADLESS: '0',
        ZD_MCP_PROFILE: path.join(ownerProfile, 'chrome-prof'),
        ...(process.platform === 'win32' ? { USERPROFILE: ownerProfile } : { HOME: ownerProfile, USERPROFILE: ownerProfile }),
      });
      // Explicit userprofile/HOME on an MCP server is preserved without overwriting or duplicating keys
      expect(written.mcpServers['custom-home'].env).toEqual(ownerConfig.mcpServers['custom-home'].env);
      // Other local stdio MCP servers stay present and get the owner profile; remote HTTP servers stay untouched
      expect(written.mcpServers.helper.env).toEqual(
        process.platform === 'win32' ? { USERPROFILE: ownerProfile } : { HOME: ownerProfile, USERPROFILE: ownerProfile },
      );
      expect(written.mcpServers.remote).toEqual({ serverUrl: 'http://127.0.0.1:9999/mcp' });
      expect(written.mcpServers.qed).toMatchObject({ serverUrl: 'http://127.0.0.1:4242/mcp?session=sess-334' });
      // Owner's original config stays untouched
      expect(JSON.parse(fs.readFileSync(ownerFile, 'utf8'))).toEqual(ownerConfig);

      // Terminal home copies the same resolved MCP config
      const termHome = prepareTerminalHome(serverHome, { pid: 123, csrfToken: 'tok' }, 4343);
      expect(JSON.parse(fs.readFileSync(path.join(termHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'))).toEqual(written);
    } finally {
      dropServerProfile(serverHome, serverEnv);
    }
  });

  it('T-334: mcpOwnerHomeEnv skips isolated agy folders and restoreMcpHomeEnv handles Windows/POSIX casing cleanly', () => {
    const isolated = path.join(qedHomeDir, 'agy-main', 'servers', 'session-abc123');
    expect(mcpOwnerHomeEnv({ QED_HOME: qedHomeDir, USERPROFILE: isolated }, 'win32', 'C:\\Users\\dev')).toEqual({
      USERPROFILE: 'C:\\Users\\dev',
    });
    expect(mcpOwnerHomeEnv({ QED_HOME: qedHomeDir, HOME: '/home/dev', USERPROFILE: isolated }, 'linux', '/home/dev')).toEqual({
      HOME: '/home/dev',
    });
    const winRestored = restoreMcpHomeEnv(
      {
        zendriver: { command: 'uv', args: ['run'], env: { ZD_MCP_HEADLESS: '0' } },
        explicitLower: { command: 'uv', env: { userprofile: 'D:\\explicit' } },
        httpOnly: { url: 'https://mcp.example.invalid/mcp' },
      },
      { USERPROFILE: 'C:\\Users\\dev' },
      'win32',
    ) as Record<string, Record<string, unknown>>;
    expect(winRestored.zendriver.env).toEqual({ USERPROFILE: 'C:\\Users\\dev', ZD_MCP_HEADLESS: '0' });
    expect(winRestored.explicitLower.env).toEqual({ userprofile: 'D:\\explicit' });
    expect(winRestored.httpOnly).toEqual({ url: 'https://mcp.example.invalid/mcp' });
  });

  it('T-367: installs fail-open delivery-hook in main/server/terminal/subagent profiles without breaking requireReadOnlyHooks', async () => {
    const cwd = path.join(tmp, 'proj-delivery');
    fs.mkdirSync(cwd, { recursive: true });
    const opts = { cwd, ownerGemini, qedSkills, env, force: true };

    // Read-only subagent keeps strict qed-readonly only and passes requireReadOnlyHooks
    const ro = await prepareSubagentProfile('sub-ro-367', { ...opts, readOnly: true });
    expect(() => requireReadOnlyHooks(ro.geminiDir)).not.toThrow();
    const roHooks = JSON.parse(fs.readFileSync(path.join(ro.geminiDir, 'config', 'hooks.json'), 'utf8'));
    expect(roHooks['qed-readonly']).toBeDefined();
    expect(roHooks['qed-subagent-delivery']).toBeUndefined();

    // Server + terminal homes get qed-subagent-delivery hooks.json
    const serverHome = await prepareServerProfile('sess-367', 4321, opts);
    try {
      const srvHooksFile = path.join(serverHome, '.gemini', 'config', 'hooks.json');
      const srvHooks = JSON.parse(fs.readFileSync(srvHooksFile, 'utf8'));
      expect(srvHooks['qed-subagent-delivery'].PreToolUse).toMatchObject([
        { matcher: 'invoke_subagent|send_message|swarm', hooks: [{ type: 'command', timeout: 10 }] },
      ]);
      const termHome = prepareTerminalHome(serverHome, { pid: 123, csrfToken: 'tok' }, 4343);
      expect(fs.readFileSync(path.join(termHome, '.gemini', 'config', 'hooks.json'), 'utf8')).toBe(fs.readFileSync(srvHooksFile, 'utf8'));

      // Execute the real installed delivery-hook command against a local HTTP stub
      const seen: Array<{ session: string | undefined; body: Record<string, unknown> }> = [];
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c as Buffer));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          seen.push({ session: req.headers[CHAT_SESSION_HEADER] as string | undefined, body });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ transformed: true, text: `TX:${String(body.text)}` }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      try {
        const command: string = srvHooks['qed-subagent-delivery'].PreToolUse[0].hooks[0].command;
        const run = (input: string, cmd = command, extraEnv?: NodeJS.ProcessEnv) =>
          new Promise<string>((resolve, reject) => {
            const child = exec(
              cmd,
              { cwd, env: extraEnv ? { ...process.env, ...extraEnv } : process.env, encoding: 'utf8', windowsHide: true, timeout: 20_000 },
              (err, stdout) => (err ? reject(err) : resolve(stdout)),
            );
            child.stdin!.end(input);
          });
        const hookEnv = { QED_SESSION: 'sess-367', QED_PORT: String(port), QED_CWD: cwd };
        const [selfRes, researchRes, imgRes, msgRes, swarmRes, noEnvRes, brokenRes] = await Promise.all([
          run(JSON.stringify({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 'Привет' } }, cwd }), command, hookEnv),
          run(JSON.stringify({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Prompt: 'Найди файлы' } }, cwd }), command, hookEnv),
          run(JSON.stringify({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', Prompt: 'Нарисуй кота' } }, cwd }), command, hookEnv),
          run(JSON.stringify({ toolCall: { name: 'send_message', args: { Recipient: 'c1', Message: 'Добавь тест' } }, cwd }), command, hookEnv),
          run(JSON.stringify({ toolCall: { name: 'swarm', args: { action: 'add', brief: 'Общий бриф', tasks: ['Задача 1', 'Задача 2'] } }, cwd }), command, hookEnv),
          run(JSON.stringify({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 'Без порта' } }, cwd }), command, { QED_SESSION: '', QED_PORT: '' }),
          run('{}', command.replace(/delivery-hook\.(js|ts)/, 'missing-delivery.$1'), hookEnv),
        ]);

        expect(JSON.parse(selfRes)).toEqual({ decision: 'allow', overwrite: { Prompt: 'TX:Привет' } });
        expect(JSON.parse(researchRes)).toEqual({ decision: 'allow', overwrite: { Prompt: 'TX:Найди файлы' } });
        expect(JSON.parse(imgRes)).toEqual({});
        expect(JSON.parse(msgRes)).toEqual({ decision: 'allow', overwrite: { Message: 'TX:Добавь тест' } });
        expect(JSON.parse(swarmRes)).toEqual({
          decision: 'allow',
          overwrite: { brief: 'TX:Общий бриф', tasks: ['TX:Задача 1', 'TX:Задача 2'] },
        });
        expect(JSON.parse(noEnvRes)).toEqual({});
        expect(JSON.parse(brokenRes)).toEqual({});

        expect(seen.every((s) => s.session === 'sess-367' && s.body.engine === 'antigravity')).toBe(true);
        const selfReq = seen.find((s) => s.body.text === 'Привет');
        const researchReq = seen.find((s) => s.body.text === 'Найди файлы');
        expect(selfReq?.body.external_system_prompt).toBeUndefined();
        expect(researchReq?.body.external_system_prompt).toBe(true);
        // image-generator was never sent to the server
        expect(seen.some((s) => s.body.text === 'Нарисуй кота')).toBe(false);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      dropServerProfile(serverHome, env);
    }
  }, 45_000);

  it('T-393: read-only subagent profile enables non-workspace read and disables terminal sandbox while enforcing hooks.json and blocking writes/secrets', async () => {
    const repo = path.join(tmp, 'proj-t393');
    const outside = path.join(tmp, 'outside-t393');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const outsideFile = path.join(outside, 'notes.txt');
    const envFile = path.join(repo, '.env');
    fs.writeFileSync(outsideFile, 'external notes\n');
    fs.writeFileSync(envFile, 'SECRET=1\n');

    const ro = await prepareSubagentProfile('sub-t393-ro', { cwd: repo, ownerGemini, qedSkills, env, readOnly: true, accessLevel: 'read-only' });
    const settings = JSON.parse(fs.readFileSync(path.join(ro.dataDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
    const cfg = JSON.parse(fs.readFileSync(path.join(ro.geminiDir, 'config', 'config.json'), 'utf8')) as { userSettings: Record<string, unknown> };
    expect(settings.toolPermission).toBeUndefined();
    expect(settings.allowNonWorkspaceAccess).toBe(true);
    expect(cfg.userSettings.permissionPreset).toBe('AGENT_PERMISSION_PRESET_REQUEST_REVIEW');
    expect(cfg.userSettings.autoExecutionPolicy).toBe('CASCADE_COMMANDS_AUTO_EXECUTION_OFF');
    expect(cfg.userSettings.nonWorkspaceFileAccessPolicy).toBe('AGENT_SETTING_POLICY_ALLOW');
    expect(cfg.userSettings.enableTerminalSandbox).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(ro.geminiDir, 'config', 'mcp_config.json'), 'utf8'))).toEqual({ mcpServers: {} });
    expect(() => requireReadOnlyHooks(ro.geminiDir)).not.toThrow();

    // Real installed readonly-hook switches cleanly on QED_SUBAGENT_ACCESS=read-only vs sandbox
    const command: string = JSON.parse(fs.readFileSync(path.join(ro.geminiDir, 'config', 'hooks.json'), 'utf8'))['qed-readonly'].PreToolUse[0].hooks[0].command;
    const run = (name: string, args: Record<string, unknown>, extraEnv: NodeJS.ProcessEnv) =>
      new Promise<{ decision?: string; reason?: string }>((resolve, reject) => {
        const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
        delete cleanEnv.QED_CWD;
        delete cleanEnv.QED_REPO;
        delete cleanEnv.QED_READ_AUTO_EXEC;
        delete cleanEnv.QED_SUBAGENT_ACCESS;
        const child = exec(
          command,
          { cwd: repo, env: { ...cleanEnv, ...extraEnv }, encoding: 'utf8', windowsHide: true, timeout: 20_000 },
          (err, stdout) => (err ? reject(err) : resolve(JSON.parse(stdout) as { decision?: string; reason?: string })),
        );
        child.stdin!.end(JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name, args } }));
      });

    const res = await Promise.all([
      run('read_file', { AbsolutePath: outsideFile }, { QED_CWD: repo, QED_SUBAGENT_ACCESS: 'read-only' }),
      run('run_command', { CommandLine: 'python -c "print(1)"' }, { QED_CWD: repo, QED_SUBAGENT_ACCESS: 'read-only', QED_READ_AUTO_EXEC: '1' }),
      run('run_command', { CommandLine: 'python -c "print(1)"' }, { QED_CWD: repo, QED_SUBAGENT_ACCESS: 'read-only', QED_READ_AUTO_EXEC: '0' }),
      run('write_file', { TargetFile: outsideFile, Content: 'no' }, { QED_CWD: repo, QED_SUBAGENT_ACCESS: 'read-only', QED_READ_AUTO_EXEC: '1' }),
      run('read_file', { AbsolutePath: envFile }, { QED_CWD: repo, QED_SUBAGENT_ACCESS: 'read-only' }),
      run('run_command', { CommandLine: 'python -c "open(\'.env\').read()"' }, { QED_CWD: repo, QED_SUBAGENT_ACCESS: 'read-only', QED_READ_AUTO_EXEC: '1' }),
      run('read_file', { AbsolutePath: outsideFile }, { QED_CWD: repo, QED_SUBAGENT_ACCESS: 'sandbox' }),
      run('run_command', { CommandLine: 'python -c "print(1)"' }, { QED_CWD: repo, QED_SUBAGENT_ACCESS: 'sandbox', QED_READ_AUTO_EXEC: '1' }),
    ]);
    expect(res.map((r) => r.decision)).toEqual(['allow', 'allow', 'deny', 'deny', 'deny', 'deny', 'deny', 'deny']);
  }, 45_000);

  it('T-410: FULL.md omits duplicated YAML frontmatter, pruneDisabledAgySkills removes disabled optional skills immediately, and subagents omit main-chat QED skills', async () => {
    const cwd = path.join(tmp, 'proj-t410');
    fs.mkdirSync(cwd, { recursive: true });
    // Owner has one custom skill that must remain available to subagents
    fs.mkdirSync(path.join(ownerGemini, 'config', 'skills', 'owner-helper'), { recursive: true });
    fs.writeFileSync(path.join(ownerGemini, 'config', 'skills', 'owner-helper', 'SKILL.md'), '---\nname: owner-helper\ndescription: Custom helper\n---\n# Helper\n');

    const shipped = path.join(PACKAGE_ROOT, 'skills');
    const mainRes = prepareMainProfile({ cwd, ownerGemini, qedSkills: shipped, env, force: true });
    expect(mainRes.skills).toContain('qed-done');
    expect(mainRes.skills).toContain('qed-task');
    expect(mainRes.skills).toContain('qed-visual');

    // 1. qed-done (>24 KiB) creates SKILL.md stub + FULL.md WITHOUT duplicated YAML frontmatter
    const doneDir = path.join(agyMainConfig(env), 'skills', 'qed-done');
    const doneStub = fs.readFileSync(path.join(doneDir, 'SKILL.md'), 'utf8');
    const doneFull = fs.readFileSync(path.join(doneDir, 'FULL.md'), 'utf8');
    expect(doneStub).toContain('description:');
    expect(doneStub).toContain('FULL.md');
    expect(doneFull.startsWith('---')).toBe(false);
    expect(doneFull).not.toMatch(/^description:/m);
    expect(doneFull).toContain('qed done');
    // Companion split files copied alongside qed-done and qed-task
    expect(fs.existsSync(path.join(doneDir, 'analysis.md'))).toBe(true);
    expect(fs.existsSync(path.join(doneDir, 'examples.md'))).toBe(true);
    // qed-task (<=24 KiB after split) has no FULL.md wrapper
    const taskDir = path.join(agyMainConfig(env), 'skills', 'qed-task');
    expect(fs.existsSync(path.join(taskDir, 'FULL.md'))).toBe(false);
    expect(fs.existsSync(path.join(taskDir, 'create.md'))).toBe(true);
    expect(fs.existsSync(path.join(taskDir, 'analysis.md'))).toBe(true);
    expect(fs.existsSync(path.join(taskDir, 'memory.md'))).toBe(true);

    // Pure skillBody helper strips leading frontmatter and preserves body verbatim
    expect(skillBody('---\nname: x\ndescription: y\n---\n# Title\nBody\n')).toBe('# Title\nBody\n');
    expect(skillBody('# No frontmatter\n')).toBe('# No frontmatter\n');

    // 2. Child subagent profile omits main-chat QED skills (qed-task, qed-done, qed-visual, etc.) while keeping qed-agent & owner skills
    const sub = await prepareSubagentProfile('sub-t410', { cwd, ownerGemini, qedSkills: shipped, env });
    const subSkillsDir = path.join(sub.geminiDir, 'config', 'skills');
    expect(fs.existsSync(path.join(subSkillsDir, 'qed-agent', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(subSkillsDir, 'owner-helper', 'SKILL.md'))).toBe(true);
    for (const omitted of ['qed-task', 'qed-done', 'qed-review', 'qed-release', 'qed-later', 'qed-notify', 'qed-device', 'qed-visual']) {
      expect(fs.existsSync(path.join(subSkillsDir, omitted)), omitted).toBe(false);
    }
    // Main profile still retains all QED skills
    expect(fs.existsSync(path.join(agyMainConfig(env), 'skills', 'qed-task', 'SKILL.md'))).toBe(true);

    // 3. pruneDisabledAgySkills removes disabled optional skills immediately without touching core/owner skills
    const removed = pruneDisabledAgySkills(['qed-visual', 'qed-task' as never], env);
    expect(removed).toContain('qed-visual');
    expect(removed).not.toContain('qed-task');
    expect(fs.existsSync(path.join(agyMainConfig(env), 'skills', 'qed-visual'))).toBe(false);
    expect(fs.existsSync(path.join(agyMainConfig(env), 'skills', 'qed-task', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(agyMainConfig(env), 'skills', 'owner-helper', 'SKILL.md'))).toBe(true);
  });
});
