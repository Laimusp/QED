/**
 * T-376 end-to-end & unit tests for universal storage routing and home-root/OS-system write protection across:
 * - Settings API (`protect_home_root`, `projects_dir`, `artifacts_dir`, `effective_projects_dir`, `effective_artifacts_dir`)
 * - Claude Code (`chatHooks` separate matchers without `|` -> `POST /hook/guard`, large Write safe limit, subagent hooks)
 * - Antigravity (`qed-path-guard`, `evaluateAgyPathGuardHook` with isolated USERPROFILE/HOME, `mergeAgyHooks` preserving user hooks)
 * - Codex (`developerInstructions`, `workspace-write` `writableRoots`, `requestApproval` `policy_denied`, `danger-full-access` `itemChanges` watchdog)
 * - T-350 compatibility (`attach_file` allows `~/qed-files/reports/` and `scratch/` while still blocking `~/.qed/`)
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  CHAT_SESSION_HEADER,
  CLAUDE_HOME_GUARD_TOOLS,
  ROUTES,
  chatHooks,
  type SettingsResponse,
} from '../shared/api.js';
import {
  QED_ALLOW_HOME_WRITE_ENV,
  QED_OWNER_HOME_ENV,
  buildHomeGuardContext,
  resolveStorageDirs,
} from '../shared/homeguard.js';
import { claimsDone } from '../shared/schema.js';
import { writeSettings } from './settings.js';
import { startServer, type StartedServer } from './serve.js';
import { subagentClaudeSettings } from './sessions.js';
import { validateAttachPath } from './chat/attachments.js';
import { evaluateAgyPathGuardHook } from './agy/path-guard-hook.js';
import {
  AGY_PATH_GUARD_MATCHER,
  clearProfileCache,
  dropServerProfile,
  mergeAgyHooks,
  prepareMainProfile,
  prepareServerProfile,
  prepareSubagentProfile,
  prepareTerminalHome,
  requireReadOnlyHooks,
} from './agy/profile.js';
import { threadParams } from './codex/launch.js';
import { sandboxPolicyOf } from './codex/policy.js';
import { CodexSession, type CodexApp } from './codex/session.js';
import { agyMainConfig } from '../shared/agypaths.js';

async function api<T>(base: string, method: string, p: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: T }> {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as T };
}

class MiniCodexServer {
  readonly http: http.Server;
  readonly wss: WebSocketServer;
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly answers: Array<{ id: number | string; result?: unknown; error?: unknown }> = [];
  port = 0;
  private sock: WebSocket | null = null;

  constructor() {
    this.http = http.createServer((req, res) => {
      res.statusCode = req.url === '/readyz' ? 200 : 404;
      res.end();
    });
    this.wss = new WebSocketServer({ server: this.http });
    this.wss.on('connection', (ws) => {
      this.sock = ws;
      ws.on('message', (d) => {
        const m = JSON.parse(String(d)) as { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };
        if (m.method) {
          this.calls.push({ method: m.method, params: m.params ?? {} });
          if (m.id !== undefined) {
            const result =
              m.method === 'initialize'
                ? { userAgent: 'fake' }
                : m.method === 'thread/start'
                  ? { thread: { id: 'thr-guard-1' } }
                  : m.method === 'turn/start'
                    ? { turn: { id: 'turn-1' } }
                    : {};
            ws.send(JSON.stringify({ id: m.id, result }));
          }
        } else if (m.id !== undefined) {
          this.answers.push({ id: m.id, ...(m.error ? { error: m.error } : { result: m.result }) });
        }
      });
    });
  }

  async ready(): Promise<void> {
    await new Promise<void>((r) => this.http.listen(0, '127.0.0.1', () => r()));
    this.port = (this.http.address() as { port: number }).port;
  }

  send(msg: Record<string, unknown>): void {
    this.sock?.send(JSON.stringify(msg));
  }

  async close(): Promise<void> {
    this.sock?.close();
    await new Promise<void>((r) => this.wss.close(() => r()));
    await new Promise<void>((r) => this.http.close(() => r()));
  }
}

describe('T-376: Claude Code /hook/guard, settings API, and attach_file compatibility', () => {
  let tmp: string;
  let srv: StartedServer | null = null;
  let savedAllowEnv: string | undefined;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t376-srv-'));
    savedAllowEnv = process.env[QED_ALLOW_HOME_WRITE_ENV];
    delete process.env[QED_ALLOW_HOME_WRITE_ENV];
  });

  afterEach(async () => {
    if (savedAllowEnv === undefined) delete process.env[QED_ALLOW_HOME_WRITE_ENV];
    else process.env[QED_ALLOW_HOME_WRITE_ENV] = savedAllowEnv;
    if (srv) {
      await srv.close();
      srv = null;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('exposes separate PreToolUse matchers without | for /hook/guard and keeps /hook/ask intact on read-only subagents', () => {
    const hooks = chatHooks(4242) as { PreToolUse: Array<{ matcher?: string; hooks: Array<{ url: string }> }> };
    const guardEntries = hooks.PreToolUse.filter((e) => e.hooks.some((h) => h.url.endsWith(ROUTES.hookGuard)));
    expect(guardEntries.map((e) => e.matcher)).toEqual([...CLAUDE_HOME_GUARD_TOOLS]);
    for (const e of guardEntries) {
      expect(e.matcher).not.toContain('|');
      expect(e.hooks.every((h) => !h.url.endsWith(ROUTES.hookGate))).toBe(true);
    }

    // Read-only subagent settings still add /hook/ask for Bash/PowerShell/Write alongside /hook/guard
    const subCfg = JSON.parse(subagentClaudeSettings(4242, true, { ...process.env, QED_HOME: tmp }, path.join(tmp, 'settings.json'))) as {
      hooks: { PreToolUse: Array<{ matcher?: string; hooks: Array<{ url: string }> }> };
    };
    const bashAsk = subCfg.hooks.PreToolUse.some((e) => e.matcher === 'Bash' && e.hooks.some((h) => h.url.endsWith(ROUTES.hookAsk)));
    const bashGuard = subCfg.hooks.PreToolUse.some((e) => e.matcher === 'Bash' && e.hooks.some((h) => h.url.endsWith(ROUTES.hookGuard)));
    expect(bashAsk).toBe(true);
    expect(bashGuard).toBe(true);
  });

  it('serves settings with effective paths and enforces POST /hook/guard synchronously including large Write payloads and live toggle', async () => {
    const qedHome = path.join(tmp, '.qed');
    fs.mkdirSync(qedHome, { recursive: true });
    const settingsFile = path.join(qedHome, 'settings.json');
    const recentFile = path.join(qedHome, 'recent.json');
    const projectsFile = path.join(qedHome, 'projects.json');
    const customProjects = path.join(tmp, 'MyProjects');
    const customArtifacts = path.join(tmp, 'my-qed-files');
    fs.mkdirSync(customProjects, { recursive: true });

    srv = await startServer({
      root: null,
      port: 0,
      staticDir: null,
      recentFile,
      projectsFile,
      settingsFile,
      mergeRetryMs: 0,
      log: () => {},
      watch: false,
    });

    // Default settings include protect_home_root: true and computed effective paths
    const init = await api<SettingsResponse>(srv.url, 'GET', ROUTES.settings);
    expect(init.status).toBe(200);
    expect(init.body.settings.protect_home_root).toBe(true);
    expect(init.body.settings.projects_dir).toBeNull();
    expect(init.body.settings.artifacts_dir).toBeNull();
    expect(init.body.effective_projects_dir).toBeTruthy();
    expect(init.body.effective_artifacts_dir).toBeTruthy();

    // Update custom projects_dir and artifacts_dir
    const patched = await api<SettingsResponse>(srv.url, 'PATCH', ROUTES.settings, {
      projects_dir: customProjects,
      artifacts_dir: customArtifacts,
    });
    expect(patched.status).toBe(200);
    expect(patched.body.effective_projects_dir).toBe(customProjects);
    expect(patched.body.effective_artifacts_dir).toBe(customArtifacts);

    // Reject unsafe artifacts_dir inside ~/.qed
    const badPatch = await api<{ error: string }>(srv.url, 'PATCH', ROUTES.settings, {
      artifacts_dir: path.join(qedHome, 'bad'),
    });
    expect(badPatch.status).toBe(400);

    const realHome = os.homedir();
    const strayInHome = path.join(realHome, 't376-stray-file-never-created.md');
    const okInReports = path.join(customArtifacts, 'reports', '2026-12-24_audit.md');
    const okDotfile = path.join(realHome, '.gitconfig');

    // Deny Write to ~ root
    const denied = await api<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }>(
      srv.url,
      'POST',
      ROUTES.hookGuard,
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        cwd: tmp,
        tool_input: { file_path: strayInHome, content: 'hello' },
      },
      { [CHAT_SESSION_HEADER]: 'sess-guard-1' },
    );
    expect(denied.status).toBe(200);
    expect(denied.body.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(denied.body.hookSpecificOutput?.permissionDecisionReason).toContain(path.join(customArtifacts, 'reports'));
    expect(denied.body.hookSpecificOutput?.permissionDecisionReason).toContain(path.join(customArtifacts, 'scratch'));
    expect(denied.body.hookSpecificOutput?.permissionDecisionReason).toContain(customProjects);
    expect(claimsDone(denied.body.hookSpecificOutput?.permissionDecisionReason ?? '')).toBe(false);

    // Large Write payload (> 2 MB) to ~ root is still safely parsed and denied
    const bigDenied = await api<{ hookSpecificOutput?: { permissionDecision?: string } }>(
      srv.url,
      'POST',
      ROUTES.hookGuard,
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        cwd: tmp,
        tool_input: { file_path: strayInHome, content: 'x'.repeat(2 * 1024 * 1024) },
      },
    );
    expect(bigDenied.status).toBe(200);
    expect(bigDenied.body.hookSpecificOutput?.permissionDecision).toBe('deny');

    // Allow Write to reports/ and dotfiles
    const okReport = await api<Record<string, unknown>>(srv.url, 'POST', ROUTES.hookGuard, {
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: tmp,
      tool_input: { file_path: okInReports, content: 'ok' },
    });
    expect(okReport.status).toBe(200);
    expect(okReport.body).toEqual({});

    const okDot = await api<Record<string, unknown>>(srv.url, 'POST', ROUTES.hookGuard, {
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: tmp,
      tool_input: { file_path: okDotfile, content: '[user]' },
    });
    expect(okDot.status).toBe(200);
    expect(okDot.body).toEqual({});

    // Deny Bash writing to ~ root
    const badBash = await api<{ hookSpecificOutput?: { permissionDecision?: string } }>(srv.url, 'POST', ROUTES.hookGuard, {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd: tmp,
      tool_input: { command: 'echo test > ~/t376-stray.txt' },
    });
    expect(badBash.body.hookSpecificOutput?.permissionDecision).toBe('deny');

    // Disabling protect_home_root takes effect immediately without restart
    await api<SettingsResponse>(srv.url, 'PATCH', ROUTES.settings, { protect_home_root: false });
    const afterOff = await api<Record<string, unknown>>(srv.url, 'POST', ROUTES.hookGuard, {
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: tmp,
      tool_input: { file_path: strayInHome, content: 'allowed now' },
    });
    expect(afterOff.status).toBe(200);
    expect(afterOff.body).toEqual({});

    // GET on /hook/guard returns 405
    const getRes = await api<{ error: string }>(srv.url, 'GET', ROUTES.hookGuard);
    expect(getRes.status).toBe(405);
  });

  it('keeps attach_file working for visible artifacts_dir (reports/ and scratch/) while preserving ~/.qed/ protection (T-350)', () => {
    const fakeHome = path.join(tmp, 'user');
    const qedHome = path.join(fakeHome, '.qed');
    const dirs = resolveStorageDirs({}, { home: fakeHome, qedHomeDir: qedHome });
    fs.mkdirSync(dirs.reportsDir, { recursive: true });
    fs.mkdirSync(dirs.scratchDir, { recursive: true });
    fs.mkdirSync(path.join(qedHome, 'chats'), { recursive: true });

    const reportFile = path.join(dirs.reportsDir, '2026-12-24_summary.txt');
    const scratchFile = path.join(dirs.scratchDir, 'draft.txt');
    const secretSettings = path.join(qedHome, 'settings.json');
    const looseFile = path.join(qedHome, 'chats', 'note.txt');
    fs.writeFileSync(reportFile, 'report');
    fs.writeFileSync(scratchFile, 'scratch');
    fs.writeFileSync(secretSettings, '{}');
    fs.writeFileSync(looseFile, 'loose');

    const attachCtx = {
      cwd: path.join(qedHome, 'chats'),
      home: fakeHome,
      qedHomeDir: qedHome,
      settingsFile: secretSettings,
    };

    expect(validateAttachPath(reportFile, attachCtx).ok).toBe(true);
    expect(validateAttachPath(scratchFile, attachCtx).ok).toBe(true);
    expect(validateAttachPath(secretSettings, attachCtx)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(validateAttachPath(looseFile, attachCtx)).toMatchObject({ ok: false, code: 'forbidden' });
  });
});

describe('T-376: Antigravity qed-path-guard and mergeAgyHooks', () => {
  let tmp: string;

  beforeEach(() => {
    clearProfileCache();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t376-agy-'));
  });

  afterEach(() => {
    clearProfileCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('mergeAgyHooks preserves user custom blocks from ~/.gemini/config/hooks.json while overlaying QED blocks and stripping qed-readonly', () => {
    const ownerHooks = {
      'user-formatter': { PreToolUse: [{ matcher: 'write_file', hooks: [{ type: 'command', command: 'echo custom' }] }] },
      'qed-readonly': { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'old' }] }] },
      'qed-path-guard': { PreToolUse: [{ matcher: 'old', hooks: [] }] },
    };
    const merged = mergeAgyHooks(ownerHooks, {
      'qed-subagent-delivery': { PreToolUse: [{ matcher: 'invoke_subagent', hooks: [] }] },
      'qed-path-guard': { PreToolUse: [{ matcher: AGY_PATH_GUARD_MATCHER, hooks: [] }] },
    });
    expect(merged['user-formatter']).toEqual(ownerHooks['user-formatter']);
    expect(merged['qed-readonly']).toBeUndefined();
    expect(merged['qed-subagent-delivery']).toBeDefined();
    expect((merged['qed-path-guard'] as { PreToolUse: Array<{ matcher: string }> }).PreToolUse[0].matcher).toBe(AGY_PATH_GUARD_MATCHER);
  });

  it('installs qed-path-guard + preserves user hooks in main/server/terminal/writable-subagent profiles while keeping read-only subagent strict', async () => {
    const fakeHome = path.join(tmp, 'home');
    const qedHome = path.join(fakeHome, '.qed');
    const ownerGemini = path.join(fakeHome, '.gemini');
    const cwd = path.join(fakeHome, 'Projects', 'app');
    fs.mkdirSync(path.join(ownerGemini, 'config'), { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(
      path.join(ownerGemini, 'config', 'hooks.json'),
      JSON.stringify({ 'my-custom-hook': { PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: 'echo ok' }] }] } }, null, 2),
    );
    const env = { ...process.env, QED_HOME: qedHome };

    // Main profile
    prepareMainProfile({ cwd, ownerGemini, env, force: true });
    const mainHooks = JSON.parse(fs.readFileSync(path.join(agyMainConfig(env), 'hooks.json'), 'utf8'));
    expect(mainHooks['my-custom-hook']).toBeDefined();
    expect(mainHooks['qed-subagent-delivery']).toBeDefined();
    expect(mainHooks['qed-path-guard'].PreToolUse[0].matcher).toBe(AGY_PATH_GUARD_MATCHER);

    // Server + terminal profile
    const serverHome = await prepareServerProfile('sess-agy-1', 4242, { cwd, ownerGemini, env, force: true });
    try {
      const srvHooksFile = path.join(serverHome, '.gemini', 'config', 'hooks.json');
      const srvHooks = JSON.parse(fs.readFileSync(srvHooksFile, 'utf8'));
      expect(srvHooks['my-custom-hook']).toBeDefined();
      expect(srvHooks['qed-path-guard']).toBeDefined();
      const termHome = prepareTerminalHome(serverHome, { port: 1111, pid: process.pid }, 2222);
      expect(fs.readFileSync(path.join(termHome, '.gemini', 'config', 'hooks.json'), 'utf8')).toBe(fs.readFileSync(srvHooksFile, 'utf8'));

      // Live subprocess check of the installed qed-path-guard command with isolated USERPROFILE/HOME!
      const cmd: string = srvHooks['qed-path-guard'].PreToolUse[0].hooks[0].command;
      const hookEnv: NodeJS.ProcessEnv = {
        ...process.env,
        QED_HOME: qedHome,
        [QED_OWNER_HOME_ENV]: fakeHome,
        USERPROFILE: serverHome,
        HOME: serverHome,
        QED_CWD: cwd,
      };
      delete hookEnv[QED_ALLOW_HOME_WRITE_ENV];
      const denyOut = JSON.parse(
        execSync(cmd, {
          input: JSON.stringify({ cwd, toolCall: { name: 'write_file', args: { Path: path.join(fakeHome, 'junk.md') } } }),
          env: hookEnv,
          encoding: 'utf8',
          windowsHide: true,
        }).trim(),
      ) as { decision?: string; reason?: string };
      expect(denyOut.decision).toBe('deny');
      expect(denyOut.reason).toContain('qed-files');

      const allowOut = JSON.parse(
        execSync(cmd, {
          input: JSON.stringify({ cwd, toolCall: { name: 'write_file', args: { Path: path.join(fakeHome, 'qed-files', 'scratch', 'ok.md') } } }),
          env: hookEnv,
          encoding: 'utf8',
          windowsHide: true,
        }).trim(),
      ) as Record<string, unknown>;
      expect(allowOut).toEqual({});
    } finally {
      dropServerProfile(serverHome, env);
    }

    // Writable subagent keeps user hooks + qed-path-guard; read-only subagent stays strict qed-readonly only
    const rw = await prepareSubagentProfile('sub-rw', { cwd, ownerGemini, env, force: true, readOnly: false });
    const rwHooks = JSON.parse(fs.readFileSync(path.join(rw.geminiDir, 'config', 'hooks.json'), 'utf8'));
    expect(rwHooks['my-custom-hook']).toBeDefined();
    expect(rwHooks['qed-path-guard']).toBeDefined();

    const ro = await prepareSubagentProfile('sub-ro', { cwd, ownerGemini, env, force: true, readOnly: true });
    expect(() => requireReadOnlyHooks(ro.geminiDir)).not.toThrow();
    const roHooks = JSON.parse(fs.readFileSync(path.join(ro.geminiDir, 'config', 'hooks.json'), 'utf8'));
    expect(roHooks['my-custom-hook']).toBeUndefined();
    expect(roHooks['qed-path-guard']).toBeUndefined();
  });

  it('evaluateAgyPathGuardHook enforces guard with isolated USERPROFILE and honors protect_home_root=false & QED_ALLOW_HOME_WRITE=1', () => {
    const fakeHome = path.join(tmp, 'user2');
    const qedHome = path.join(fakeHome, '.qed');
    const isolated = path.join(qedHome, 'agy-main', 'servers', 'session-xyz123');
    const cwd = path.join(fakeHome, 'Projects', 'demo');
    fs.mkdirSync(qedHome, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    const baseEnv: NodeJS.ProcessEnv = {
      QED_HOME: qedHome,
      [QED_OWNER_HOME_ENV]: fakeHome,
      USERPROFILE: isolated,
      HOME: isolated,
      QED_CWD: cwd,
    };

    const payload = JSON.stringify({ cwd, toolCall: { name: 'write_to_file', args: { TargetFile: path.join(fakeHome, 'stray.txt') } } });
    expect(evaluateAgyPathGuardHook(payload, baseEnv).decision).toBe('deny');

    // Relative write targeting home root falls back to QED_CWD / QED_REPO when payload.cwd is omitted (T-380)
    const relPayload = JSON.stringify({ toolCall: { name: 'write_file', args: { Path: '../../stray.txt' } } });
    expect(evaluateAgyPathGuardHook(relPayload, baseEnv).decision).toBe('deny');
    const repoOnlyEnv = { ...baseEnv, QED_REPO: cwd };
    delete repoOnlyEnv.QED_CWD;
    expect(evaluateAgyPathGuardHook(relPayload, repoOnlyEnv).decision).toBe('deny');

    // Escape hatch env var
    expect(evaluateAgyPathGuardHook(payload, { ...baseEnv, [QED_ALLOW_HOME_WRITE_ENV]: '1' })).toEqual({});

    // Setting protect_home_root: false
    writeSettings({ protect_home_root: false }, path.join(qedHome, 'settings.json'));
    expect(evaluateAgyPathGuardHook(payload, baseEnv)).toEqual({});
  });
});

describe('T-376: Codex developerInstructions, workspace-write writableRoots, approval policy_denied, and full-mode itemChanges watchdog', () => {
  let tmp: string;
  let fakeSrv: MiniCodexServer | null = null;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t376-codex-'));
  });

  afterEach(async () => {
    if (fakeSrv) {
      await fakeSrv.close();
      fakeSrv = null;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('injects storage paths into developerInstructions and adds artifactsDir to workspaceWrite writableRoots', () => {
    const dirs = resolveStorageDirs({}, { home: '/home/dev', platform: 'linux', existsDir: () => false, existsFile: () => false });
    const tp = threadParams(
      { cwd: '/home/dev/Projects/app', answer_style: 'default' },
      undefined,
      'workspace-write',
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      true,
      { dirs, protectHomeRoot: true },
    );
    expect(tp.developerInstructions).toContain(dirs.reportsDir);
    expect(tp.developerInstructions).toContain(dirs.scratchDir);
    expect(tp.developerInstructions).toContain(dirs.projectsDir);
    expect(tp.developerInstructions).toContain('≥ 3 связанных файлов');

    // Read-only omits write routing rules
    const roTp = threadParams(
      { cwd: '/home/dev/Projects/app', answer_style: 'default' },
      undefined,
      'read-only',
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      true,
      { dirs, protectHomeRoot: true },
    );
    expect(roTp.developerInstructions ?? '').not.toContain(dirs.reportsDir);

    // sandboxPolicyOf adds artifactsDir only in workspace-write
    expect(sandboxPolicyOf('workspace-write', [dirs.artifactsDir])).toMatchObject({
      type: 'workspaceWrite',
      writableRoots: [dirs.artifactsDir],
    });
    expect(sandboxPolicyOf('read-only', [dirs.artifactsDir])).toEqual({ type: 'readOnly', networkAccess: false });
    expect(sandboxPolicyOf('danger-full-access', [dirs.artifactsDir])).toEqual({ type: 'dangerFullAccess' });
  });

  it('sends artifactsDir in turn/start writableRoots and policy-denies home-root requestApproval in workspace-write', async () => {
    fakeSrv = new MiniCodexServer();
    await fakeSrv.ready();
    const fakeHome = path.join(tmp, 'home');
    const cwd = path.join(fakeHome, 'Projects', 'app');
    const qedHome = path.join(fakeHome, '.qed');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(qedHome, { recursive: true });
    const guardCtx = buildHomeGuardContext({}, { home: fakeHome, qedHomeDir: qedHome, cwd });

    const info = {
      session_id: 's-codex-safe',
      task: null,
      state: 'running' as const,
      started: new Date().toISOString(),
      updated: new Date().toISOString(),
      cwd,
      cols: 120,
      rows: 30,
      worktree: false,
      agent: 'codex' as const,
    };

    const app: CodexApp = {
      log: () => {},
      version: '0.1.0',
      info: () => info,
      changed: () => {},
      hookEnv: () => process.env,
      live: () => true,
      markIdle: () => {},
      runHook: async () => ({ context: '', block: null }),
      threadParams: () => ({ cwd, sandbox: 'workspace-write' }),
      policyCeiling: () => 'workspace-write',
      writableRoots: () => [guardCtx.artifactsDir],
      homeGuard: (c) => ({ ...guardCtx, ...(c ? { cwd: c } : {}) }),
    };

    const session = new CodexSession(app, 's-codex-safe', fakeSrv.port, { sandbox: 'workspace-write' });
    try {
      await session.connect();
      await session.begin({ cwd, sandbox: 'workspace-write' }, {});
      await session.send('hello', []);

      const turnCall = fakeSrv.calls.find((c) => c.method === 'turn/start');
      expect(turnCall?.params.sandboxPolicy).toMatchObject({
        type: 'workspaceWrite',
        writableRoots: [guardCtx.artifactsDir],
      });

      // Simulate item/started with a fileChange to ~/stray.md followed by requestApproval -> policy_denied + developerItem
      fakeSrv.send({
        method: 'item/started',
        params: {
          threadId: 'thr-guard-1',
          turnId: 'turn-1',
          item: {
            id: 'fc-bad-1',
            type: 'fileChange',
            changes: [{ path: path.join(fakeHome, 'stray.md'), kind: { type: 'add' } }],
          },
        },
      });
      fakeSrv.send({
        id: 101,
        method: 'item/fileChange/requestApproval',
        params: { threadId: 'thr-guard-1', turnId: 'turn-1', itemId: 'fc-bad-1' },
      });
      // Command execution writing to ~ root -> also policy_denied
      fakeSrv.send({
        id: 102,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'thr-guard-1', turnId: 'turn-1', itemId: 'cmd-bad-1', command: `echo hi > "${path.join(fakeHome, 'junk.txt')}"`, cwd },
      });

      await new Promise((r) => setTimeout(r, 80));
      expect(fakeSrv.answers).toContainEqual({ id: 101, result: { decision: 'decline' } });
      expect(fakeSrv.answers).toContainEqual({ id: 102, result: { decision: 'decline' } });
      expect(session.hasOpenAsk()).toBe(false);

      const injected = fakeSrv.calls.filter((c) => c.method === 'thread/inject_items');
      const injectedText = JSON.stringify(injected);
      expect(injectedText).toContain(guardCtx.reportsDir.replace(/\\/g, '\\\\'));
      expect(injectedText).toContain(guardCtx.scratchDir.replace(/\\/g, '\\\\'));
    } finally {
      session.close();
    }
  });

  it('runs live itemChanges watchdog in danger-full-access and injects developerItem to move misplaced home-root files', async () => {
    fakeSrv = new MiniCodexServer();
    await fakeSrv.ready();
    const fakeHome = path.join(tmp, 'home-full');
    const cwd = path.join(fakeHome, 'Projects', 'app');
    const qedHome = path.join(fakeHome, '.qed');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(qedHome, { recursive: true });
    const guardCtx = buildHomeGuardContext({}, { home: fakeHome, qedHomeDir: qedHome, cwd });

    const info = {
      session_id: 's-codex-full',
      task: null,
      state: 'running' as const,
      started: new Date().toISOString(),
      updated: new Date().toISOString(),
      cwd,
      cols: 120,
      rows: 30,
      worktree: false,
      agent: 'codex' as const,
    };

    const app: CodexApp = {
      log: () => {},
      version: '0.1.0',
      info: () => info,
      changed: () => {},
      hookEnv: () => process.env,
      live: () => true,
      markIdle: () => {},
      runHook: async () => ({ context: '', block: null }),
      threadParams: () => ({ cwd, sandbox: 'danger-full-access' }),
      policyCeiling: () => 'danger-full-access',
      homeGuard: (c) => ({ ...guardCtx, ...(c ? { cwd: c } : {}) }),
    };

    const session = new CodexSession(app, 's-codex-full', fakeSrv.port, { sandbox: 'danger-full-access' });
    try {
      await session.connect();
      await session.begin({ cwd, sandbox: 'danger-full-access' }, {});
      const callsBefore = fakeSrv.calls.filter((c) => c.method === 'thread/inject_items').length;

      // Allowed dotfile write -> no watchdog injection
      const dotFile = path.join(fakeHome, '.gitconfig');
      fs.writeFileSync(dotFile, '[user]\n');
      fakeSrv.send({
        method: 'item/completed',
        params: {
          threadId: 'thr-guard-1',
          turnId: 'turn-1',
          item: {
            id: 'fc-dot-1',
            type: 'fileChange',
            status: 'completed',
            changes: [{ path: dotFile, kind: { type: 'update' }, diff: '' }],
          },
        },
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(fakeSrv.calls.filter((c) => c.method === 'thread/inject_items').length).toBe(callsBefore);

      // Misplaced non-dot file in ~ root -> watchdog injects developerItem demanding move to reports/ or scratch/
      const strayFile = path.join(fakeHome, 'oops-report.md');
      fs.writeFileSync(strayFile, '# Oops\n');
      fakeSrv.send({
        method: 'item/completed',
        params: {
          threadId: 'thr-guard-1',
          turnId: 'turn-1',
          item: {
            id: 'fc-stray-1',
            type: 'fileChange',
            status: 'completed',
            changes: [{ path: strayFile, kind: { type: 'add' }, diff: '' }],
          },
        },
      });
      await new Promise((r) => setTimeout(r, 80));

      const afterInjects = fakeSrv.calls.filter((c) => c.method === 'thread/inject_items').slice(callsBefore);
      expect(afterInjects.length).toBe(1);
      const itemJson = JSON.stringify(afterInjects[0].params.items);
      expect(itemJson).toContain('oops-report.md');
      expect(itemJson).toContain('reports');
      expect(itemJson).toContain('scratch');
    } finally {
      session.close();
    }
  });
});
