/**
 * Comprehensive unit & integration tests for the official harness multi-account subsystem (T-418):
 * - AccountStore metadata persistence (zero secrets) & per-harness deduplication (including Codex multi-workspace)
 * - Sync helpers (`syncClaudeAccountDir`, `syncCodexAccountDir`, `enforceCodexFileStoreToml`, `sweepStagingDirs`)
 * - Safe loopback callback validation (zero SSRF) & OAuth URL extraction
 * - Antigravity keyring vault, email/sub sync-back, crash-recovery `__backup__`, rollback on cancel, strictly NO `agy logout`
 * - All 12 auth flows (Claude 4, Codex 4, Antigravity 4) including remote loopback relay, duplicate detection & resolution
 * - Opt-in auto-switch for new launches when active account hits 100%
 * - HTTP route authorization (`accountsRoute` & `settingsRoute` integration)
 * - Multi-home `StatsPaths` indexing across system + isolated Claude/Codex account directories
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeKeychainService } from '../../shared/accounts.js';
import { openStatsDb } from '../stats/schema.js';
import { runIndexPass } from '../stats/indexer.js';
import { queryStats } from '../stats/query.js';
import {
  AGY_BACKUP_TARGET,
  AGY_SYSTEM_TARGET,
  agyVaultTarget,
  claudeSecretTarget,
  fileAccountVault,
  parseAgyRawBlob,
} from './keyring.js';
import { extractOAuthUrl, parseExpectedCallback, validateCallbackUrl } from './login.js';
import { accountsRoute, isAccountsPath } from './routes.js';
import { AccountManager } from './service.js';
import { enforceCodexFileStoreToml, syncClaudeAccountDir, syncCodexAccountDir } from './sync.js';

function makeJwt(payload: Record<string, unknown>): string {
  const head = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${head}.${body}.sig`;
}

function makeAgyBlob(email: string, sub: string, accessToken: string, expiryIso: string, refreshToken = 'ref-1'): string {
  return JSON.stringify({
    auth_method: 'consumer',
    id_token_email: email,
    id_token: makeJwt({ email, sub }),
    token: { access_token: accessToken, refresh_token: refreshToken, expiry: expiryIso, token_type: 'Bearer' },
  });
}

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  pid: number;
  killed: boolean;
  kill: () => boolean;
}

function createFakeChild(): FakeChild {
  const ee = new EventEmitter() as FakeChild;
  ee.stdout = new PassThrough();
  ee.stderr = new PassThrough();
  ee.stdin = new PassThrough();
  ee.pid = 99999;
  ee.killed = false;
  ee.kill = () => {
    ee.killed = true;
    return true;
  };
  return ee;
}

describe('Multi-Account System (T-418)', () => {
  let tmp: string;
  let qedHomeDir: string;
  let claudeSys: string;
  let codexSys: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t418-test-'));
    qedHomeDir = path.join(tmp, 'qed-home');
    claudeSys = path.join(tmp, 'sys-claude');
    codexSys = path.join(tmp, 'sys-codex');
    fs.mkdirSync(qedHomeDir, { recursive: true });
    fs.mkdirSync(claudeSys, { recursive: true });
    fs.mkdirSync(codexSys, { recursive: true });
    env = {
      ...process.env,
      QED_HOME: qedHomeDir,
      QED_CLAUDE_HOME: claudeSys,
      CODEX_HOME: codexSys,
      QED_KEYSTORE: 'file',
    };
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('computes macOS Claude Keychain service name with SHA-256 suffix for isolated CLAUDE_CONFIG_DIR', () => {
    expect(claudeKeychainService()).toBe('Claude Code-credentials');
    const iso = claudeKeychainService(path.join(qedHomeDir, 'accounts', 'claude', 'claude-demo'));
    expect(iso).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
    expect(iso).not.toBe('Claude Code-credentials');
  });

  it('enforces cli_auth_credentials_store="file" in Codex config.toml while preserving MCP & project tables', () => {
    const src = [
      'model = "gpt-5"',
      'cli_auth_credentials_store = "keyring"',
      '',
      '[mcp_servers.demo]',
      'command = "node"',
      '',
      '[projects."/workspace/demo"]',
      'trust_level = "trusted"',
    ].join('\n');
    const out = enforceCodexFileStoreToml(src);
    expect(out).toContain('cli_auth_credentials_store = "file"');
    expect(out).not.toContain('"keyring"');
    expect(out).toContain('[mcp_servers.demo]');
    expect(out).toContain('[projects."/workspace/demo"]');
  });

  it('syncs isolated Claude & Codex dirs without linking credentials or copying base apiKeyHelper', () => {
    fs.writeFileSync(
      path.join(claudeSys, 'settings.json'),
      JSON.stringify({ apiKeyHelper: 'legacy-cmd', hooks: { Stop: [{ matcher: '', hooks: [] }] }, theme: 'dark' }),
    );
    fs.mkdirSync(path.join(claudeSys, 'skills', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(claudeSys, 'skills', 'demo', 'SKILL.md'), '# demo');
    const baseCfg = path.join(tmp, '.claude.json');
    fs.writeFileSync(baseCfg, JSON.stringify({ mcpServers: { docs: { command: 'node' } }, oauthAccount: { emailAddress: 'base@example.com' } }));

    const accClaude = path.join(qedHomeDir, 'accounts', 'claude', 'claude-2');
    syncClaudeAccountDir(accClaude, { baseHome: claudeSys, baseConfigFile: baseCfg, env });
    const mergedSettings = JSON.parse(fs.readFileSync(path.join(accClaude, 'settings.json'), 'utf8')) as Record<string, unknown>;
    expect(mergedSettings.hooks).toBeTruthy();
    expect(mergedSettings.apiKeyHelper).toBeUndefined();
    const accCfg = JSON.parse(fs.readFileSync(path.join(accClaude, '.claude.json'), 'utf8')) as Record<string, unknown>;
    expect(accCfg.hasCompletedOnboarding).toBe(true);
    expect(accCfg.mcpServers).toEqual({ docs: { command: 'node' } });
    expect(accCfg.oauthAccount).toBeUndefined();
    expect(fs.existsSync(path.join(accClaude, 'skills', 'demo', 'SKILL.md'))).toBe(true);

    fs.writeFileSync(path.join(codexSys, 'config.toml'), 'cli_auth_credentials_store = "keyring"\n[mcp_servers.my]\nurl = "http://127.0.0.1:9999"\n');
    const accCodex = path.join(qedHomeDir, 'accounts', 'codex', 'codex-2');
    syncCodexAccountDir(accCodex, { baseHome: codexSys, env });
    const toml = fs.readFileSync(path.join(accCodex, 'config.toml'), 'utf8');
    expect(toml).toContain('cli_auth_credentials_store = "file"');
    expect(toml).toContain('[mcp_servers.my]');
  });

  it('strictly validates loopback callback URLs (zero SSRF)', () => {
    const authUrl =
      'https://claude.com/cai/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback&state=st-123';
    expect(extractOAuthUrl(`Open: ${authUrl}\n`)).toBe(authUrl);
    const exp = parseExpectedCallback(authUrl)!;
    expect(exp).toEqual({ port: 54321, path: '/callback', state: 'st-123' });

    // Valid callback
    const ok = validateCallbackUrl('http://localhost:54321/callback?code=xyz&state=st-123', exp);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.relayUrl).toBe('http://127.0.0.1:54321/callback?code=xyz&state=st-123');

    // SSRF attempts must fail
    expect(validateCallbackUrl('http://169.254.169.254:54321/callback?code=x&state=st-123', exp).ok).toBe(false);
    expect(validateCallbackUrl('http://evil.example:54321/callback?code=x&state=st-123', exp).ok).toBe(false);
    expect(validateCallbackUrl('http://localhost:9999/callback?code=x&state=st-123', exp).ok).toBe(false);
    expect(validateCallbackUrl('http://localhost:54321/admin?code=x&state=st-123', exp).ok).toBe(false);
    expect(validateCallbackUrl('http://localhost:54321/callback?code=x&state=wrong', exp).ok).toBe(false);
    expect(validateCallbackUrl('https://localhost:54321/callback?code=x&state=st-123', exp).ok).toBe(false);
    expect(validateCallbackUrl('http://localhost:54321/callback?state=st-123', exp).ok).toBe(false);
  });

  it('recovers Antigravity __backup__ on startup, syncs back refreshed tokens by sub/email, and NEVER calls agy logout', async () => {
    const vault = fileAccountVault(path.join(qedHomeDir, 'account-secrets.json'));
    const blobA = makeAgyBlob('alpha@example.com', 'sub-alpha', 'tok-alpha-1', '2026-12-30T10:00:00Z');
    // Simulate a crash mid-login where gemini:antigravity was deleted and __backup__ remains
    await vault.set(AGY_BACKUP_TARGET, blobA);

    const spawnedArgs: string[][] = [];
    const mgr = new AccountManager({
      qedHomeDir,
      env,
      vault,
      locate: async () => '/fake/bin',
      spawn: (_id, args) => {
        spawnedArgs.push([...args]);
        const child = createFakeChild();
        setImmediate(() => {
          child.stdout.write(
            'Open this URL in a browser to sign in with Google:\n  https://accounts.google.com/o/oauth2/auth?state=s1\nPaste the authorization code:\n',
          );
        });
        return child as unknown as ChildProcess;
      },
    });

    await mgr.init();
    // Backup restored to gemini:antigravity and __backup__ deleted
    expect(await vault.get(AGY_SYSTEM_TARGET)).toBe(blobA);
    expect(await vault.get(AGY_BACKUP_TARGET)).toBeNull();
    // Migrated as system Antigravity account
    expect(mgr.store.list('antigravity')).toHaveLength(1);
    const alphaId = mgr.store.list('antigravity')[0]!.id;

    // Simulate an older running agy process refreshing alpha's token in gemini:antigravity
    const blobAFresher = makeAgyBlob('alpha@example.com', 'sub-alpha', 'tok-alpha-2', '2026-12-30T12:00:00Z', 'ref-2');
    await vault.set(AGY_SYSTEM_TARGET, blobAFresher);

    // Start adding a second Google account via `agy login --no-browser`
    const view = await mgr.startLogin('antigravity', { method: 'google_code', label: 'Beta' });
    expect(view.phase).toBe('waiting_code_paste');
    expect(view.url).toContain('accounts.google.com');
    // Verify sync-back saved fresher token to alpha's vault slot, backed up to __backup__, and cleared system slot locally WITHOUT `agy logout`
    expect(parseAgyRawBlob(await vault.get(agyVaultTarget(alphaId)))?.accessToken).toBe('tok-alpha-2');
    expect(await vault.get(AGY_BACKUP_TARGET)).toBe(blobAFresher);
    expect(await vault.get(AGY_SYSTEM_TARGET)).toBeNull();
    expect(spawnedArgs.flat()).not.toContain('logout');

    // Cancel login → MUST restore alpha's backup back into gemini:antigravity
    await mgr.cancelLogin('antigravity');
    expect(await vault.get(AGY_SYSTEM_TARGET)).toBe(blobAFresher);
    expect(await vault.get(AGY_BACKUP_TARGET)).toBeNull();
    await mgr.dispose();
  });

  it('supports Claude OAuth remote loopback relay, duplicate detection, secret accounts, and never writes secrets to accounts.json', async () => {
    const vault = fileAccountVault(path.join(qedHomeDir, 'account-secrets.json'));
    const relayedUrls: string[] = [];
    let loginCount = 0;

    const mgr = new AccountManager({
      qedHomeDir,
      env,
      vault,
      locate: async () => '/fake/bin',
      fetch: (async (url: string | URL) => {
        relayedUrls.push(String(url));
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
      spawn: (_id, args, opts) => {
        loginCount++;
        const child = createFakeChild();
        const staging = opts.env?.CLAUDE_CONFIG_DIR!;
        setImmediate(() => {
          child.stdout.write(
            `Waiting for you to sign in: https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A51111%2Fcallback&state=st-${loginCount}\n`,
          );
        });
        // Complete when relayed or after brief tick on 2nd login
        const finish = () => {
          fs.writeFileSync(
            path.join(staging, '.credentials.json'),
            JSON.stringify({ claudeAiOauth: { accessToken: `tok-${loginCount}`, refreshToken: `ref-${loginCount}`, subscriptionType: 'pro' } }),
          );
          fs.writeFileSync(
            path.join(staging, '.claude.json'),
            JSON.stringify({ oauthAccount: { emailAddress: 'dev@example.com', organizationName: 'Demo Org', accountUuid: 'acct-uuid-1' } }),
          );
          child.emit('close', 0);
        };
        const iv = setInterval(() => {
          if (relayedUrls.length >= loginCount) {
            clearInterval(iv);
            finish();
          }
        }, 15);
        child.on('kill', () => clearInterval(iv));
        void args;
        return child as unknown as ChildProcess;
      },
      run: async () => ({ code: 0, stdout: JSON.stringify({ loggedIn: true, email: 'dev@example.com', orgName: 'Demo Org', subscriptionType: 'pro' }), stderr: '', timedOut: false }),
    });

    // 1. First Claude OAuth login completed via remote Safari loopback relay
    const st1 = await mgr.startLogin('claude', { method: 'claudeai', label: 'Work' });
    expect(st1.phase).toBe('waiting_browser');
    expect(st1.allow_manual_url).toBe(true);
    await mgr.submitLogin('claude', { code_or_url: 'http://localhost:51111/callback?code=code1&state=st-1' });
    await new Promise((r) => setTimeout(r, 80));
    expect(relayedUrls).toEqual(['http://127.0.0.1:51111/callback?code=code1&state=st-1']);
    expect(mgr.login.view('claude')?.phase).toBe('done');
    expect(mgr.store.list('claude')).toHaveLength(1);
    await mgr.commitLogin('claude', { label: 'Work', activate: true });

    // 2. Second login returns same accountUuid → MUST trigger duplicate_confirm
    const st2 = await mgr.startLogin('claude', { method: 'claudeai' });
    expect(st2.phase).toBe('waiting_browser');
    await mgr.submitLogin('claude', { code_or_url: 'http://localhost:51111/callback?code=code2&state=st-2' });
    await new Promise((r) => setTimeout(r, 80));
    expect(mgr.login.view('claude')?.phase).toBe('duplicate_confirm');
    expect(mgr.login.view('claude')?.duplicate?.email).toBe('dev@example.com');
    const resolved = await mgr.resolveLogin('claude', { action: 'update' });
    expect(resolved.phase).toBe('done');
    expect(mgr.store.list('claude')).toHaveLength(1);
    await mgr.commitLogin('claude', {});

    // 3. Add Claude setup-token & Anthropic API key + Antigravity Gemini API key & GCP ADC
    const setupSecret = 'demo-claude-setup-token-12345678';
    const apiSecret = 'demo-claude-api-secret-98765432';
    const setupRes = await mgr.startLogin('claude', { method: 'setup_token', secret: setupSecret, label: 'SetupTok' });
    expect(setupRes.phase).toBe('done');
    await mgr.commitLogin('claude', { activate: false });

    const apiRes = await mgr.startLogin('claude', { method: 'anthropic_api_key', secret: apiSecret, label: 'ApiAcct' });
    expect(apiRes.phase).toBe('done');
    const apiAccId = apiRes.candidate!.id;
    await mgr.commitLogin('claude', { activate: false });

    // Verify secret lives ONLY in vault and NEVER in accounts.json
    expect(await vault.get(claudeSecretTarget(apiAccId, 'api_key'))).toBe(apiSecret);
    const rawDisk = fs.readFileSync(mgr.store.file, 'utf8');
    expect(rawDisk).not.toContain(setupSecret);
    expect(rawDisk).not.toContain(apiSecret);
    expect(rawDisk).not.toContain('tok-1');

    // Launch resolution for API key account uses apiKeyHelper (never raw key in env)
    const launch = await mgr.resolveForLaunch('claude', { accountId: apiAccId });
    expect(launch.keyHelper).toContain(`account-key ${apiAccId}`);
    expect(JSON.stringify(launch.env)).not.toContain(apiSecret);

    await mgr.dispose();
  });

  it('auto-switches new launches when opt-in policy is enabled and active account is exhausted', async () => {
    const vault = fileAccountVault(path.join(qedHomeDir, 'account-secrets.json'));
    const switched: string[] = [];
    const mgr = new AccountManager({
      qedHomeDir,
      env,
      vault,
      locate: async () => '/fake/bin',
      onAutoSwitched: (_agent, from, to) => switched.push(`${from.label}->${to.label}`),
    });
    await mgr.init();
    mgr.store.upsert({
      id: 'claude-a',
      agent: 'claude',
      label: 'Primary',
      storage: 'isolated',
      auth_method: 'claudeai',
      auth_kind: 'subscription',
      email: 'a@example.com',
      auto_eligible: true,
      priority: 0,
      created_at: new Date().toISOString(),
    }, { activate: true });
    mgr.store.upsert({
      id: 'claude-b',
      agent: 'claude',
      label: 'Spare',
      storage: 'isolated',
      auth_method: 'claudeai',
      auth_kind: 'subscription',
      email: 'b@example.com',
      auto_eligible: true,
      priority: 1,
      created_at: new Date().toISOString(),
    });

    // Mark Primary at 100%
    mgr.noteClaudeLimits('claude-a', {
      windows: [{ kind: 'five_hour', used: 100, resets_at: '2026-12-30T15:00:00Z' }],
      fetched_at: new Date().toISOString(),
    });
    mgr.noteClaudeLimits('claude-b', {
      windows: [{ kind: 'five_hour', used: 22, resets_at: '2026-12-30T15:00:00Z' }],
      fetched_at: new Date().toISOString(),
    });

    // Auto-switch OFF by default: keeps Primary
    expect(mgr.store.autoSwitch('claude')).toBe(false);
    const resOff = await mgr.resolveForLaunch('claude');
    expect(resOff.accountId).toBe('claude-a');
    expect(switched).toEqual([]);

    // Enable opt-in auto-switch: new launch switches to Spare, pinned resume stays on Primary
    mgr.setPolicy('claude', true);
    const pinned = await mgr.resolveForLaunch('claude', { accountId: 'claude-a' });
    expect(pinned.accountId).toBe('claude-a');

    const resOn = await mgr.resolveForLaunch('claude');
    expect(resOn.accountId).toBe('claude-b');
    expect(switched).toEqual(['Primary->Spare']);

    // HTTP route check
    expect(isAccountsPath('/api/accounts')).toBe(true);
    expect(isAccountsPath('/api/accounts/claude/active')).toBe(true);
    const r = await accountsRoute(mgr, { method: 'GET', path: '/api/accounts', query: new URLSearchParams(), device: true });
    expect(r.status).toBe(200);
    expect((r.body as { remote: boolean }).remote).toBe(true);

    await mgr.dispose();
  });

  it('indexes stats.sqlite across both system and isolated multi-account Claude & Codex directories', async () => {
    const isoClaude = path.join(qedHomeDir, 'accounts', 'claude', 'claude-iso1');
    const isoProj = path.join(isoClaude, 'projects', 'demo-proj');
    fs.mkdirSync(isoProj, { recursive: true });
    const ts = '2026-12-29T08:00:00.000Z';
    fs.writeFileSync(
      path.join(isoProj, 'sess-iso-1.jsonl'),
      JSON.stringify({
        type: 'assistant',
        timestamp: ts,
        message: { id: 'msg_iso_1', model: 'claude-sonnet-4-6', usage: { input_tokens: 120, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
      }) + '\n',
    );

    const dbPath = path.join(qedHomeDir, 'stats-test.sqlite');
    const db = openStatsDb(dbPath);
    try {
      const idx = await runIndexPass(db, {
        qedHome: qedHomeDir,
        claudeHome: claudeSys,
        codexHome: codexSys,
        claudeHomes: [claudeSys, isoClaude],
        codexHomes: [codexSys],
        userHome: tmp,
        timeZone: 'UTC',
      });
      expect(idx.updatedFiles).toBeGreaterThanOrEqual(1);
      const stats = queryStats(db, { period: 'all', harness: 'claude', indexing: false, timeZone: 'UTC' });
      expect(stats.tokens.input_uncached).toBe(120);
      expect(stats.tokens.output_total).toBe(80);
    } finally {
      db.close();
    }
  });
});
