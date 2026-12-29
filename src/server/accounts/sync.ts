/**
 * Isolated directory synchronization for Claude Code (`CLAUDE_CONFIG_DIR`) and Codex (`CODEX_HOME`) accounts (T-418).
 *
 * Keeps OAuth credentials and session journals strictly isolated per account while mirroring shared user config
 * (`settings.json` + QED hooks, `skills/`, `output-styles/`, `CLAUDE.md`, user `mcpServers`, Codex `config.toml`
 * with forced `cli_auth_credentials_store = "file"`).
 */
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentKind } from '../../shared/api.js';
import { accountsDir, claudeKeychainService } from '../../shared/accounts.js';
import { claudeHome, codexHome } from '../../shared/journal.js';
import { selfCommandLine } from '../../shared/self.js';
import { writeFileAtomic } from '../../shared/store.js';

function ensureDirSecure(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* Windows */
  }
}

function chmodSafe(file: string, mode: number): void {
  try {
    if (fs.existsSync(file)) fs.chmodSync(file, mode);
  } catch {
    /* Windows */
  }
}

function writeIfChanged(file: string, content: string): boolean {
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) return false;
  } catch {
    /* rewrite */
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, content);
  return true;
}

function samePathNorm(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function copyDirRecursive(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(src, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const from = path.join(src, e.name);
    const to = path.join(dst, e.name);
    try {
      if (e.isDirectory()) copyDirRecursive(from, to);
      else if (e.isFile()) fs.copyFileSync(from, to);
    } catch {
      /* skip unreadable entries */
    }
  }
}

/** Links `dst` → `src` via directory junction (Windows) or symlink (POSIX), falling back to copy on permission error. */
export function linkOrCopyDir(src: string, dst: string): void {
  let st: fs.Stats;
  try {
    st = fs.statSync(src);
  } catch {
    return;
  }
  if (!st.isDirectory()) return;
  try {
    const existing = fs.lstatSync(dst);
    if (existing.isSymbolicLink()) {
      const target = fs.readlinkSync(dst);
      const resolved = path.resolve(path.dirname(dst), target);
      if (samePathNorm(resolved, src)) return;
      fs.unlinkSync(dst);
    } else if (existing.isDirectory()) {
      // Already a real directory (e.g. copy fallback): keep updated only if empty or copied
      return;
    } else {
      fs.unlinkSync(dst);
    }
  } catch {
    /* dst does not exist yet */
  }
  try {
    fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    copyDirRecursive(src, dst);
  }
}

function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Prepares/synchronizes an isolated `CLAUDE_CONFIG_DIR` from the user's base `~/.claude`.
 *
 * Strictly isolated inside `accDir` (NEVER symlinked): `.credentials.json`, `.claude.json`, `projects/`.
 * Mirrored from base: `settings.json` (including QED hooks, stripping `apiKeyHelper`), `skills/`, `output-styles/`,
 * `agents/`, `commands/`, `CLAUDE.md`, and user `mcpServers` into `.claude.json` (preserving `oauthAccount` & `projects`).
 */
export function syncClaudeAccountDir(
  accDir: string,
  opts: {
    baseHome?: string;
    baseConfigFile?: string;
    env?: NodeJS.ProcessEnv;
    log?: (line: string) => void;
  } = {},
): void {
  const env = opts.env ?? process.env;
  const baseHome = opts.baseHome ?? claudeHome({ ...env, CLAUDE_CONFIG_DIR: undefined });
  const baseCfgFile = opts.baseConfigFile ?? path.join(os.homedir(), '.claude.json');
  ensureDirSecure(accDir);
  chmodSafe(path.join(accDir, '.credentials.json'), 0o600);

  if (samePathNorm(accDir, baseHome)) return;

  // 1. settings.json: inherit base settings + hooks without copying base apiKeyHelper
  const baseSettings = readJsonObject(path.join(baseHome, 'settings.json'));
  if (baseSettings) {
    const curSettings = readJsonObject(path.join(accDir, 'settings.json')) ?? {};
    const merged: Record<string, unknown> = { ...baseSettings, ...curSettings };
    // Always keep QED/base hooks in sync from base settings.json
    if (baseSettings.hooks !== undefined) merged.hooks = baseSettings.hooks;
    // Never copy apiKeyHelper from base settings into a subscription/isolated account
    if (!('apiKeyHelper' in curSettings)) delete merged.apiKeyHelper;
    writeIfChanged(path.join(accDir, 'settings.json'), JSON.stringify(merged, null, 2) + '\n');
  }

  // 2. Shared skill/style/command folders via junction/symlink
  for (const sub of ['skills', 'output-styles', 'agents', 'commands']) {
    linkOrCopyDir(path.join(baseHome, sub), path.join(accDir, sub));
  }

  // 3. Personal CLAUDE.md
  const baseClaudeMd = path.join(baseHome, 'CLAUDE.md');
  try {
    if (fs.existsSync(baseClaudeMd) && fs.statSync(baseClaudeMd).isFile()) {
      writeIfChanged(path.join(accDir, 'CLAUDE.md'), fs.readFileSync(baseClaudeMd, 'utf8'));
    }
  } catch (e) {
    opts.log?.(`синхронизация CLAUDE.md: ${(e as Error).message}`);
  }

  // 4. Mirror user mcpServers into <accDir>/.claude.json without touching oauthAccount or projects
  const accCfgFile = path.join(accDir, '.claude.json');
  const accCfg = readJsonObject(accCfgFile) ?? {};
  const baseCfg = readJsonObject(baseCfgFile);
  let cfgDirty = false;
  if (accCfg.hasCompletedOnboarding !== true) {
    accCfg.hasCompletedOnboarding = true;
    cfgDirty = true;
  }
  const baseMcps = baseCfg?.mcpServers;
  if (baseMcps && typeof baseMcps === 'object' && !Array.isArray(baseMcps)) {
    const curMcps =
      accCfg.mcpServers && typeof accCfg.mcpServers === 'object' && !Array.isArray(accCfg.mcpServers)
        ? { ...(accCfg.mcpServers as Record<string, unknown>) }
        : {};
    for (const [k, v] of Object.entries(baseMcps as Record<string, unknown>)) {
      if (!(k in curMcps)) {
        curMcps[k] = v;
        cfgDirty = true;
      }
    }
    if (cfgDirty) accCfg.mcpServers = curMcps;
  }
  if (cfgDirty || !fs.existsSync(accCfgFile)) {
    writeIfChanged(accCfgFile, JSON.stringify(accCfg, null, 2) + '\n');
    chmodSafe(accCfgFile, 0o600);
  }
}

/**
 * Forces top-level `cli_auth_credentials_store = "file"` in a TOML document while preserving all tables
 * (`[mcp_servers.*]`, `[projects.*]`, model preferences, etc.).
 */
export function enforceCodexFileStoreToml(baseToml: string): string {
  const lines = baseToml.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inSection = false;
  let replaced = false;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) inSection = true;
    if (!inSection && /^\s*cli_auth_credentials_store\s*=/.test(line)) {
      if (!replaced) {
        out.push('cli_auth_credentials_store = "file"');
        replaced = true;
      }
      continue;
    }
    out.push(line);
  }
  if (!replaced) {
    out.unshift('cli_auth_credentials_store = "file"');
  }
  return out.join('\n').replace(/\n*$/, '\n');
}

/**
 * Prepares/synchronizes an isolated `CODEX_HOME` from the user's base `~/.codex`.
 *
 * Strictly isolated inside `accDir`: `auth.json`, `sessions/`, `archived_sessions/`, `state_*.sqlite`,
 * `session_index.jsonl`, `generated_images/`.
 * Mirrored from base: `config.toml` (with forced `cli_auth_credentials_store = "file"`) and `skills/`.
 */
export function syncCodexAccountDir(
  accDir: string,
  opts: {
    baseHome?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): void {
  const env = opts.env ?? process.env;
  const baseHome = opts.baseHome ?? codexHome({ ...env, CODEX_HOME: undefined });
  ensureDirSecure(accDir);
  chmodSafe(path.join(accDir, 'auth.json'), 0o600);

  if (samePathNorm(accDir, baseHome)) return;

  let baseToml = '';
  try {
    const srcToml = path.join(baseHome, 'config.toml');
    if (fs.existsSync(srcToml)) baseToml = fs.readFileSync(srcToml, 'utf8');
  } catch {
    /* start from minimal config */
  }
  writeIfChanged(path.join(accDir, 'config.toml'), enforceCodexFileStoreToml(baseToml));
  linkOrCopyDir(path.join(baseHome, 'skills'), path.join(accDir, 'skills'));
}

/** Creates an isolated staging directory `<qedHome>/accounts/<agent>/.staging-<hex>` with mode 0700. */
export function makeStagingDir(qedHomeDir: string, agent: 'claude' | 'codex'): string {
  const dir = path.join(accountsDir(process.env, qedHomeDir), agent, `.staging-${randomBytes(6).toString('hex')}`);
  ensureDirSecure(dir);
  return dir;
}

/** Cleans up any orphaned `.staging-*` directories left behind after a crash or interrupted login. */
export function sweepStagingDirs(qedHomeDir: string, log?: (line: string) => void): number {
  let removed = 0;
  for (const agent of ['claude', 'codex'] as const) {
    const parent = path.join(accountsDir(process.env, qedHomeDir), agent);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || !e.name.startsWith('.staging-')) continue;
      const full = path.join(parent, e.name);
      try {
        removeIsolatedAccountDir(full, { agent });
        removed++;
      } catch (err) {
        log?.(`очистка временной папки входа ${e.name}: ${(err as Error).message}`);
      }
    }
  }
  return removed;
}

/** Removes an isolated account directory (or only its credential files when `keepHistory` is true) + macOS Keychain entry. */
export function removeIsolatedAccountDir(dir: string, opts: { keepHistory?: boolean; agent?: AgentKind } = {}): void {
  if (opts.agent === 'claude' && process.platform === 'darwin') {
    const svc = claudeKeychainService(dir);
    try {
      spawnSync('security', ['delete-generic-password', '-s', svc], { windowsHide: true, timeout: 5_000 });
    } catch {
      /* ignore missing entry */
    }
  }
  if (opts.keepHistory) {
    for (const name of opts.agent === 'codex' ? ['auth.json'] : ['.credentials.json']) {
      try {
        fs.rmSync(path.join(dir, name), { force: true });
      } catch {
        /* ignore */
      }
    }
    return;
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore */
  }
}

/** Copies fresh credential files from staging into an existing account folder (for duplicate «Обновить вход»). */
export function copyCredentialsFromStaging(agent: 'claude' | 'codex', stagingDir: string, targetDir: string): void {
  ensureDirSecure(targetDir);
  if (agent === 'claude') {
    const srcCred = path.join(stagingDir, '.credentials.json');
    if (fs.existsSync(srcCred)) {
      writeFileAtomic(path.join(targetDir, '.credentials.json'), fs.readFileSync(srcCred, 'utf8'));
      chmodSafe(path.join(targetDir, '.credentials.json'), 0o600);
    }
    const srcCfg = readJsonObject(path.join(stagingDir, '.claude.json'));
    if (srcCfg?.oauthAccount) {
      const dstCfgFile = path.join(targetDir, '.claude.json');
      const dstCfg = readJsonObject(dstCfgFile) ?? {};
      dstCfg.oauthAccount = srcCfg.oauthAccount;
      dstCfg.hasCompletedOnboarding = true;
      writeFileAtomic(dstCfgFile, JSON.stringify(dstCfg, null, 2) + '\n');
      chmodSafe(dstCfgFile, 0o600);
    }
  } else {
    const srcAuth = path.join(stagingDir, 'auth.json');
    if (fs.existsSync(srcAuth)) {
      writeFileAtomic(path.join(targetDir, 'auth.json'), fs.readFileSync(srcAuth, 'utf8'));
      chmodSafe(path.join(targetDir, 'auth.json'), 0o600);
    }
  }
}

/** Command for Claude Code's `--settings.apiKeyHelper` for an Anthropic API key account (key stays in OS Keyring). */
export function claudeAccountKeyHelper(accountId: string): string {
  return selfCommandLine(['account-key', accountId]);
}
