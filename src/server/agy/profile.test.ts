import fs from 'node:fs';
import { exec } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  pruneSubagentProfiles,
  restoreMcpHomeEnv,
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
    expect(fs.existsSync(path.join(agyMainConfig(env), 'hooks.json'))).toBe(false);
    await prepareSubagentProfile('reader', opts);
    expect(fs.existsSync(file)).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(cwd, 'mcp_config.json'), 'utf8')).mcpServers.demo).toBeDefined();
    fs.mkdirSync(file);
    await expect(prepareSubagentProfile('reader', { ...opts, readOnly: true })).rejects.toThrow();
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
});
