/**
 * The profile of agy the board's main sessions run on (T-250): `<QED_HOME>/agy-main/.gemini` (shared/agypaths.ts) —
 * separate from ~/.gemini and the second opinion's profile. Settings are applied on every launch,
 * even when skills have been cached or a previous session had full permission.
 * - `config/skills/`: QED's skills (the package the server runs) and the owner's skills of agy (`~/.gemini/config/skills`,
 *   a link followed) — agy takes a skill whose SKILL.md is at most 24 KB, so a bigger one gets a short SKILL.md with its
 *   name and description that sends the model to the whole text (`FULL.md` next to it);
 * - `config/mcp_config.json`: the owner's MCP servers of agy, copied.
 * Login: the record in Windows Credential Manager is the system's (one for every profile) — nothing to copy.
 * Permission files must be written before launch. Optional skills and onboarding are best effort.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_SKILLS, QED_MCP_SERVER_NAME, isOptionalSkill, qedMcpUrl, type OptionalSkillName, type SubagentAccessLevel } from '../../shared/api.js';
import { AGY_APP_DATA_DIR, agyMainConfig, agyMainData, agyMainGeminiDir, agyMainHome, agySubagentGeminiDir, agySubagentHome, agySubagentsDir } from '../../shared/agypaths.js';
import { cmdSafeLine, PACKAGE_ROOT, shellToken } from '../../shared/self.js';
import { writeFileAtomic } from '../../shared/store.js';

/** agy reads a skill whose SKILL.md is at most this (agy 1.5.14, `agy-customizations`). */
export const SKILL_MAX_BYTES = 24 * 1024;
/** The file of the skills QED put there itself: the ones gone from their source are removed. */
const MANAGED_FILE = '.qed-managed.json';
/** How long a prepared `agy-main` profile is reused without re-walking skills and rewriting files (T-275). */
export const PROFILE_CACHE_TTL_MS = 30_000;
/** Default age after which leftover non-live `agy-sub/<id>` folders are pruned (24 h). */
const SUBAGENT_PRUNE_AGE_MS = 24 * 60 * 60 * 1000;

let tmpSeq = 0;

const pathKey = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

function isInsideDir(root: string, candidate: string, caseInsensitive: boolean): boolean {
  const r = path.resolve(root);
  const c = path.resolve(candidate);
  const rel = path.relative(caseInsensitive ? r.toLowerCase() : r, caseInsensitive ? c.toLowerCase() : c);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function envLookup(env: Record<string, unknown>, key: string, caseInsensitive: boolean): string | undefined {
  if (!caseInsensitive) {
    const v = env[key];
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  }
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function hasEnvKey(env: Record<string, unknown>, key: string, caseInsensitive: boolean): boolean {
  if (!caseInsensitive) return Object.hasOwn(env, key);
  const target = key.toLowerCase();
  return Object.keys(env).some((k) => k.toLowerCase() === target);
}

/**
 * Owner home variables overridden by `host.ts` for `agy server run` (`USERPROFILE`, and `HOME` on POSIX).
 * Restored on local stdio MCP servers so spawned tools (Chrome, uv, Playwright, etc.) never inherit the
 * ephemeral `<QED_HOME>/agy-main/servers/session-*` profile directory (T-334).
 */
export function mcpOwnerHomeEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fallbackHome: string = os.homedir(),
): Record<string, string> {
  const ci = platform === 'win32';
  const isolatedRoots = [agyMainHome(env), agySubagentsDir(env)];
  const usable = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    if (!trimmed) return undefined;
    if (isolatedRoots.some((root) => isInsideDir(root, trimmed, ci))) return undefined;
    return trimmed;
  };
  const out: Record<string, string> = {};
  if (platform === 'win32') {
    const profile = usable(envLookup(env, 'USERPROFILE', true)) ?? usable(fallbackHome);
    if (profile) out.USERPROFILE = profile;
  } else {
    const home = usable(envLookup(env, 'HOME', false)) ?? usable(fallbackHome);
    if (home) out.HOME = home;
    const profile = usable(envLookup(env, 'USERPROFILE', false));
    if (profile) out.USERPROFILE = profile;
  }
  return out;
}

/**
 * Restores owner home variables on local stdio (`command`) MCP servers copied into a shared `agy server run`
 * profile. Remote/HTTP servers (`serverUrl`/`url`) and any explicit user `env` keys stay untouched (T-334).
 */
export function restoreMcpHomeEnv(
  servers: Record<string, unknown>,
  homeEnv: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): Record<string, unknown> {
  const entries = Object.entries(homeEnv);
  if (!entries.length) return { ...servers };
  const ci = platform === 'win32';
  const out: Record<string, unknown> = Object.create(null);
  for (const [name, raw] of Object.entries(servers)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      out[name] = raw;
      continue;
    }
    const entry = raw as Record<string, unknown>;
    if (typeof entry.command !== 'string' || !entry.command.trim()) {
      out[name] = entry;
      continue;
    }
    if (entry.env !== undefined && (!entry.env || typeof entry.env !== 'object' || Array.isArray(entry.env))) {
      out[name] = entry;
      continue;
    }
    const currentEnv = (entry.env as Record<string, unknown> | undefined) ?? {};
    const added: Record<string, string> = {};
    for (const [key, value] of entries) {
      if (!hasEnvKey(currentEnv, key, ci)) added[key] = value;
    }
    out[name] = Object.keys(added).length ? { ...entry, env: { ...added, ...currentEnv } } : entry;
  }
  return out;
}

interface CachedProfile {
  at: number;
  geminiDir: string;
  skills: string[];
}

const profileCache = new Map<string, CachedProfile>();
let profileChain: Promise<unknown> = Promise.resolve();

/** Drops cached profile preparation state (tests). */
export function clearProfileCache(): void {
  profileCache.clear();
}

interface AccessOptions {
  fullAccess?: boolean;
  blockedMcps?: readonly string[];
  disabledSkills?: readonly OptionalSkillName[];
  readOnly?: boolean;
  /** T-393: three-level access mode (`full`, `read-only`, `sandbox`); `readOnly: true` without this defaults to `sandbox`. */
  accessLevel?: SubagentAccessLevel;
}

function effectiveAgyAccess(opts?: AccessOptions): SubagentAccessLevel {
  if (opts?.accessLevel) return opts.accessLevel;
  return opts?.readOnly ? 'sandbox' : 'full';
}

export interface ProfileOptions extends AccessOptions {
  /** the session's folder: trusted in agy's terminal */
  cwd: string;
  /** the owner's `.gemini` (default `~/.gemini`) */
  ownerGemini?: string;
  /** QED's skills (default `<package>/skills`) */
  qedSkills?: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /** bypass TTL cache (tests or explicit refresh) */
  force?: boolean;
  /** clock override (tests) */
  now?: () => number;
}

function readJson(file: string): Record<string, unknown> {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Retries transient Windows rename locks (`EPERM`/`EBUSY`) briefly when another reader inspects the target file. */
function renameWithRetry(src: string, dst: string): void {
  let last: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (e) {
      last = e;
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break;
      // tiny busy-wait (5-20 ms) inside a serialized critical section to let Windows release transient handle
      const until = Date.now() + 5 * (attempt + 1);
      while (Date.now() < until) {
        /* spin */
      }
    }
  }
  try {
    fs.rmSync(src, { force: true });
  } catch {
    /* ignore */
  }
  throw last;
}

/** Writes `text` to `file` only when it differs (unique tmp suffix + Windows EPERM/EBUSY retry). */
function writeIfChanged(file: string, text: string | Buffer): void {
  try {
    const was = fs.readFileSync(file);
    if (Buffer.isBuffer(text) ? was.equals(text) : was.toString('utf8') === text) return;
  } catch {
    /* none yet */
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`;
  if (typeof text === 'string') {
    fs.writeFileSync(tmp, text, 'utf8');
    try {
      renameWithRetry(tmp, file);
    } catch {
      writeFileAtomic(file, text);
    }
    return;
  }
  fs.writeFileSync(tmp, text);
  renameWithRetry(tmp, file);
}

/** `settings.json` of agy's data folder: QED's keys over what is there. */
export function mainSettings(was: Record<string, unknown>, cwd: string, owner: Record<string, unknown> = {}, opts?: AccessOptions): Record<string, unknown> {
  const trusted = Array.isArray(was.trustedWorkspaces) ? was.trustedWorkspaces.filter((x): x is string => typeof x === 'string') : [];
  const key = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const list = trusted.some((t) => key(t) === key(cwd)) ? trusted : [...trusted, cwd].slice(-200);
  // the terminal asks for a colour scheme on a profile without one (its first start): the owner's, else dark
  const colorScheme = typeof was.colorScheme === 'string' ? was.colorScheme : typeof owner.colorScheme === 'string' ? owner.colorScheme : 'dark';
  const access = effectiveAgyAccess(opts);
  if (access === 'read-only') {
    // Level 2 («только чтение»): allow reading files outside cwd (Desktop, scratch, other projects),
    // while keeping PreToolUse + ACP permission checks active (never `always-proceed`).
    const { toolPermission: _tp, ...rest } = was;
    return { ...rest, colorScheme, allowNonWorkspaceAccess: true, trustedWorkspaces: list };
  }
  if (opts?.fullAccess !== true || access !== 'full') {
    const { toolPermission: _tp, ...rest } = was;
    return { ...rest, colorScheme, allowNonWorkspaceAccess: false, trustedWorkspaces: list };
  }
  return { ...was, colorScheme, toolPermission: 'always-proceed', allowNonWorkspaceAccess: true, trustedWorkspaces: list };
}

/** `cache/onboarding.json`: the terminal's first-start screens are done (the login is the system's record). */
export const ONBOARDED = { consumerOnboardingComplete: true, enterpriseOnboardingComplete: false, onboardingComplete: true } as const;

/** Only an explicit opt-in enables command auto-execution outside the sandbox. */
export function mainConfig(was: Record<string, unknown>, opts?: AccessOptions): Record<string, unknown> {
  const user = was.userSettings && typeof was.userSettings === 'object' && !Array.isArray(was.userSettings) ? (was.userSettings as Record<string, unknown>) : {};
  const access = effectiveAgyAccess(opts);
  if (access === 'read-only') {
    // Level 2 («только чтение»): non-workspace reads & analysis scripts allowed under PreToolUse + ACP review gate.
    return {
      ...was,
      userSettings: {
        ...user,
        permissionPreset: 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW',
        autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_OFF',
        nonWorkspaceFileAccessPolicy: 'AGENT_SETTING_POLICY_ALLOW',
        enableTerminalSandbox: false,
      },
    };
  }
  if (opts?.fullAccess !== true || access !== 'full') {
    return {
      ...was,
      userSettings: {
        ...user,
        permissionPreset: 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW',
        autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_OFF',
        nonWorkspaceFileAccessPolicy: 'AGENT_SETTING_POLICY_DENY',
        enableTerminalSandbox: true,
      },
    };
  }
  return {
    ...was,
    userSettings: {
      ...user,
      permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO',
      autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER',
      nonWorkspaceFileAccessPolicy: 'AGENT_SETTING_POLICY_ALLOW',
      enableTerminalSandbox: false,
    },
  };
}

/** Main-chat-only built-in QED skills omitted from child subagent profiles so subagents do not load board workflows (T-410). */
export const SUBAGENT_OMITTED_QED_SKILLS: readonly string[] = BUILTIN_SKILLS.filter((s) => s !== 'qed-agent');

/** The frontmatter of a SKILL.md: its `name` and `description` lines as they are. */
export function skillHead(text: string): { head: string; name: string } | null {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(text);
  if (!m) return null;
  const name = /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(m[1])?.[1] ?? '';
  return { head: m[0].replace(/\r\n/g, '\n').replace(/^﻿/, ''), name };
}

/** The body of a SKILL.md without its YAML frontmatter (used for `FULL.md` so frontmatter is not duplicated, T-410). */
export function skillBody(text: string): string {
  const clean = text.replace(/^\uFEFF/, '');
  const m = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(clean);
  return m ? clean.slice(m[0].length).replace(/^(?:\r?\n)+/, '') : clean;
}

/**
 * The SKILL.md agy gets for a skill: the file itself when it fits, else its frontmatter and a pointer to the whole text
 * (`fullPath`): the model reads it with its file tool before it acts.
 */
export function skillFor(text: string, fullPath: string): string {
  if (Buffer.byteLength(text, 'utf8') <= SKILL_MAX_BYTES) return text;
  const h = skillHead(text);
  const head = h?.head ?? '---\nname: skill\ndescription: QED\n---\n';
  return `${head}\n# Полный текст навыка\n\nЭтот навык длиннее, чем Antigravity берёт в SKILL.md. Прежде чем что-то делать по нему, прочитай целиком файл\n\`${fullPath}\`\n(инструментом чтения файлов, все части до конца) и выполняй его, как если бы он был здесь. Аргументы, с которыми навык вызвали, относятся к нему.\n`;
}

/** A tree of files, by their path relative to `dir` (links followed). */
function filesOf(dir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const walk = (d: string, rel: string, depth: number) => {
    if (depth > 6) return;
    let names: string[];
    try {
      names = fs.readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const full = path.join(d, n);
      let st: fs.Stats;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      const r = rel ? `${rel}/${n}` : n;
      if (st.isDirectory()) walk(full, r, depth + 1);
      else if (st.isFile() && st.size <= 8 * 1024 * 1024) {
        try {
          out.set(r, fs.readFileSync(full));
        } catch {
          /* unreadable: left out */
        }
      }
    }
  };
  walk(dir, '', 0);
  return out;
}

/** The skills of `src` (folders with a SKILL.md) by name. */
function skillsIn(src: string): Map<string, string> {
  const out = new Map<string, string>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(src);
  } catch {
    return out;
  }
  for (const n of names) {
    const dir = path.join(src, n);
    try {
      if (fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, 'SKILL.md'))) out.set(n, dir);
    } catch {
      /* a broken link */
    }
  }
  return out;
}

/** Copies one skill into the profile: its files as they are, SKILL.md as agy takes it (`skillFor`); prunes stale files. */
function syncSkill(src: string, dst: string): void {
  const files = filesOf(src);
  const keep = new Set<string>();
  for (const [rel, data] of files) {
    const to = path.join(dst, ...rel.split('/'));
    keep.add(pathKey(to));
    if (rel === 'SKILL.md') {
      const full = path.join(dst, 'FULL.md');
      const text = data.toString('utf8');
      if (Buffer.byteLength(text, 'utf8') > SKILL_MAX_BYTES) {
        writeIfChanged(full, skillBody(text));
        keep.add(pathKey(full));
      } else {
        fs.rmSync(full, { force: true });
      }
      writeIfChanged(to, skillFor(text, full));
    } else writeIfChanged(to, data);
  }
  const prune = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        prune(full);
        try {
          if (!fs.readdirSync(full).length) fs.rmdirSync(full);
        } catch {
          /* ignore */
        }
      } else if (!keep.has(pathKey(full))) {
        fs.rmSync(full, { force: true });
      }
    }
  };
  prune(dst);
}

/** QED's skills and the owner's in `config/skills`; disabled optional skills and skills gone from their source go (T-351). */
export function syncSkills(
  dstRoot: string,
  sources: readonly string[],
  log?: (line: string) => void,
  disabledSkills: readonly OptionalSkillName[] = [],
  extraExcluded: readonly string[] = [],
): string[] {
  fs.mkdirSync(dstRoot, { recursive: true });
  const managedFile = path.join(dstRoot, MANAGED_FILE);
  const before = new Set(Array.isArray(readJson(managedFile).skills) ? (readJson(managedFile).skills as unknown[]).filter((x): x is string => typeof x === 'string') : []);
  const disabled = new Set<string>([...disabledSkills.filter(isOptionalSkill), ...extraExcluded]);
  const now = new Map<string, string>();
  // QED's first: a skill of the owner's of the same name does not take its place
  for (const src of sources) {
    for (const [name, dir] of skillsIn(src)) {
      if (disabled.has(name)) continue;
      if (!now.has(name)) now.set(name, dir);
    }
  }
  for (const [name, dir] of now) {
    try {
      syncSkill(dir, path.join(dstRoot, name));
    } catch (e) {
      log?.(`профиль Antigravity: навык ${name} не скопирован: ${(e as Error).message}`);
    }
  }
  for (const name of new Set([...before, ...disabled])) {
    if (now.has(name)) continue;
    try {
      fs.rmSync(path.join(dstRoot, name), { recursive: true, force: true });
    } catch {
      /* removed next time */
    }
  }
  const names = [...now.keys()].sort();
  writeIfChanged(managedFile, JSON.stringify({ skills: names }, null, 2));
  return names;
}

/**
 * Immediately removes disabled optional QED skills from existing `agy-main` skill folders (`config/skills` and
 * `config/subagent-skills`) without waiting for the next Antigravity launch (T-410).
 */
export function pruneDisabledAgySkills(
  disabledSkills: readonly OptionalSkillName[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const disabled = [...new Set(disabledSkills.filter(isOptionalSkill))];
  if (!disabled.length) return [];
  const config = agyMainConfig(env);
  const removed = new Set<string>();
  for (const sub of ['skills', 'subagent-skills']) {
    const dir = path.join(config, sub);
    if (!fs.existsSync(dir)) continue;
    for (const name of disabled) {
      const target = path.join(dir, name);
      if (!fs.existsSync(target)) continue;
      try {
        fs.rmSync(target, { recursive: true, force: true });
        removed.add(name);
      } catch {
        /* cleaned on next profile prepare */
      }
    }
    const managedFile = path.join(dir, MANAGED_FILE);
    if (fs.existsSync(managedFile)) {
      const prev = readJson(managedFile).skills;
      if (Array.isArray(prev)) {
        const next = prev.filter((x): x is string => typeof x === 'string' && !disabled.includes(x as OptionalSkillName));
        if (next.length !== prev.length) {
          try {
            writeIfChanged(managedFile, JSON.stringify({ skills: next }, null, 2));
          } catch {
            /* best effort */
          }
        }
      }
    }
  }
  return [...removed].sort();
}

/** A short fingerprint of the profile's state (logs). */
export function profileStamp(names: readonly string[]): string {
  return createHash('sha1').update(names.join('\n')).digest('hex').slice(0, 8);
}

/** Work only on QED's copy, leaving the original config intact. */
export function filterMcpConfig(raw: string, names: readonly string[] = []): string {
  if (!names.length) return raw;
  const blocked = new Set(names.map(s => s.toLowerCase()));
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
    const servers = parsed.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return raw;
    let changed = false;
    const kept: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(servers as Record<string, unknown>)) {
      if (blocked.has(k.toLowerCase())) {
        changed = true;
        continue;
      }
      kept[k] = v;
    }
    if (!changed) return raw;
    return `${JSON.stringify({ ...parsed, mcpServers: kept }, null, 2)}\n`;
  } catch {
    throw new Error('Не удалось проверить список MCP Antigravity → проверь mcp_config.json');
  }
}

function mcpConfig(owner: string, opts: AccessOptions): string {
  const src = path.join(owner, 'config', 'mcp_config.json');
  if (effectiveAgyAccess(opts) !== 'full' || !fs.statSync(src, { throwIfNoEntry: false })) return '{"mcpServers":{}}\n';
  return filterMcpConfig(fs.readFileSync(src, 'utf8'), opts.blockedMcps);
}

/** agy invokes the command via cmd /c or sh -c. Never resolve node or the hook script from the project. */
function agyHookArgs(base: 'readonly-hook' | 'delivery-hook' | 'path-guard-hook', missingError: string): string[] {
  const here = fileURLToPath(import.meta.url);
  const dev = here.endsWith('.ts');
  const entry = path.join(path.dirname(here), dev ? `${base}.ts` : `${base}.js`);
  const args = dev ? [path.join(PACKAGE_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), entry] : [entry];
  for (const file of args) {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(missingError);
  }
  return args;
}

/** Antigravity tools checked by the QED home-root/system write guard (`qed-path-guard`, T-376). */
export const AGY_PATH_GUARD_MATCHER =
  'write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|create_file|run_command';

function failOpenAgyCommand(args: readonly string[]): string {
  return process.platform === 'win32'
    ? `@${cmdSafeLine(process.execPath, [...args])} || (echo {} & exit /b 0)`
    : `${[process.execPath, ...args].map(shellToken).join(' ')} || printf '{}\\n'`;
}

function readOnlyHooks(): string {
  const args = agyHookArgs('readonly-hook', 'Не найдена проверка команд Antigravity → переустанови QED');
  // @ keeps cmd /c from stripping the first and last quotes around paths with spaces.
  // Even a missing executable after an update must produce a valid denial with exit 0.
  // Keep the shell fallback ASCII even on a Russian Windows console.
  const fallback = JSON.stringify({ decision: 'deny', reason: 'Проверка недоступна. Используй read_file или простые команды чтения без блоков { }.' })
    .replace(/[^\x00-\x7f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const command = process.platform === 'win32'
    ? `@${cmdSafeLine(process.execPath, args)} || (echo ${fallback} & exit /b 0)`
    : `${[process.execPath, ...args].map(shellToken).join(' ')} || printf '%s\\n' '${fallback}'`;
  const hooks = [{ type: 'command', command, timeout: 30 }];
  return JSON.stringify({ 'qed-readonly': { PreToolUse: [{ matcher: '*', hooks }] } }, null, 2) + '\n';
}

function subagentDeliveryBlock(): Record<string, unknown> {
  const args = agyHookArgs('delivery-hook', 'Не найден обработчик субагентов Antigravity → переустанови QED');
  const hooks = [{ type: 'command', command: failOpenAgyCommand(args), timeout: 10 }];
  return { 'qed-subagent-delivery': { PreToolUse: [{ matcher: 'invoke_subagent|send_message|swarm', hooks }] } };
}

function pathGuardBlock(): Record<string, unknown> {
  const args = agyHookArgs('path-guard-hook', 'Не найден обработчик защиты путей Antigravity → переустанови QED');
  const hooks = [{ type: 'command', command: failOpenAgyCommand(args), timeout: 10 }];
  return { 'qed-path-guard': { PreToolUse: [{ matcher: AGY_PATH_GUARD_MATCHER, hooks }] } };
}

/** Fail-open PreToolUse hook for built-in subagent prompt delivery (layout_switch / send_mode=file, T-367). */
export function subagentDeliveryHooks(): string {
  return JSON.stringify(subagentDeliveryBlock(), null, 2) + '\n';
}

/**
 * Merges QED's managed Antigravity hook blocks (`qed-subagent-delivery`, `qed-path-guard`) on top of the user's
 * own `~/.gemini/config/hooks.json` without erasing or duplicating custom user blocks (T-376).
 * Drops any stale `qed-readonly` block in writable profiles.
 */
export function mergeAgyHooks(
  ownerHooks: unknown,
  qedBlocks: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  if (ownerHooks && typeof ownerHooks === 'object' && !Array.isArray(ownerHooks)) {
    for (const [k, v] of Object.entries(ownerHooks as Record<string, unknown>)) {
      if (k === 'qed-readonly') continue;
      merged[k] = v;
    }
  }
  for (const [k, v] of Object.entries(qedBlocks)) {
    merged[k] = v;
  }
  return merged;
}

/** Builds merged writable `hooks.json` (user blocks from `ownerGemini/config/hooks.json` + QED delivery & path guard). */
export function writableAgyHooks(ownerGemini: string): string {
  const ownerHooks = readJson(path.join(ownerGemini, 'config', 'hooks.json'));
  const merged = mergeAgyHooks(ownerHooks, { ...subagentDeliveryBlock(), ...pathGuardBlock() });
  return JSON.stringify(merged, null, 2) + '\n';
}

/** Verify the complete QED gate in the isolated read-only profile. */
export function requireReadOnlyHooks(geminiDir: string): void {
  if (fs.readFileSync(path.join(geminiDir, 'config', 'hooks.json'), 'utf8') !== readOnlyHooks()) {
    throw new Error('Проверка команд Antigravity повреждена → запусти субагента заново');
  }
}

function prepareProfileFiles(opts: AccessOptions & {
  data: string;
  config: string;
  cwd: string;
  owner: string;
  log?: (line: string) => void;
  cachedSkills?: string[];
  skillsMode: { kind: 'sync'; sources: readonly string[] } | { kind: 'link'; target: string; fallbackSources: readonly string[]; exclude?: readonly string[] };
}): string[] {
  let skills: string[] = [];
  const step = (what: string, fn: () => void) => {
    try {
      fn();
    } catch (e) {
      opts.log?.(`профиль Antigravity: ${what} не записан: ${(e as Error).message}`);
    }
  };
  // A stale full profile must never survive a failed permission downgrade.
  const settings = mainSettings(readJson(path.join(opts.data, 'settings.json')), opts.cwd, readJson(path.join(opts.owner, 'antigravity-cli', 'settings.json')), opts);
  writeIfChanged(path.join(opts.data, 'settings.json'), JSON.stringify(settings, null, 2) + '\n');
  const config = path.join(opts.config, 'config.json');
  writeIfChanged(config, JSON.stringify(mainConfig(readJson(config), opts), null, 2) + '\n');
  writeIfChanged(path.join(opts.config, 'mcp_config.json'), mcpConfig(opts.owner, opts));
  if (effectiveAgyAccess(opts) === 'full') {
    step('hooks.json', () => writeIfChanged(path.join(opts.config, 'hooks.json'), writableAgyHooks(opts.owner)));
  }
  if (opts.cachedSkills) return [...opts.cachedSkills];
  step('onboarding.json', () => {
    const file = path.join(opts.data, 'cache', 'onboarding.json');
    if (readJson(file).onboardingComplete !== true) writeIfChanged(file, `${JSON.stringify(ONBOARDED, null, 2)}\n`);
  });
  step('навыки', () => {
    const dstSkills = path.join(opts.config, 'skills');
    if (opts.skillsMode.kind === 'sync') {
      skills = syncSkills(dstSkills, opts.skillsMode.sources, opts.log, opts.disabledSkills);
      return;
    }
    fs.mkdirSync(opts.config, { recursive: true });
    let linked = false;
    try {
      const st = fs.lstatSync(dstSkills);
      if (st.isSymbolicLink()) {
        const curTarget = pathKey(fs.realpathSync(dstSkills));
        const wantTarget = pathKey(fs.realpathSync(opts.skillsMode.target));
        if (curTarget === wantTarget) linked = true;
        else fs.unlinkSync(dstSkills);
      } else {
        fs.rmSync(dstSkills, { recursive: true, force: true });
      }
    } catch {
      /* not created yet or broken link */
      try {
        if (fs.lstatSync(dstSkills, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(dstSkills);
      } catch {
        /* ignore */
      }
    }
    if (!linked) {
      try {
        fs.symlinkSync(opts.skillsMode.target, dstSkills, process.platform === 'win32' ? 'junction' : 'dir');
        linked = true;
      } catch {
        linked = false;
      }
    }
    if (!linked) {
      skills = syncSkills(dstSkills, opts.skillsMode.fallbackSources, opts.log, opts.disabledSkills, opts.skillsMode.exclude);
    }
  });
  return skills;
}

export function prepareMainProfile(o: ProfileOptions): { geminiDir: string; skills: string[] } {
  const env = o.env ?? process.env;
  const gemini = agyMainGeminiDir(env);
  const data = agyMainData(env);
  const config = agyMainConfig(env);
  const owner = o.ownerGemini ?? path.join(os.homedir(), '.gemini');
  const qedSkills = o.qedSkills ?? path.join(PACKAGE_ROOT, 'skills');
  const now = (o.now ?? Date.now)();
  const disabledKey = [...new Set((o.disabledSkills ?? []).filter(isOptionalSkill))].sort().join(',');
  const cacheKey = `${pathKey(gemini)}|${pathKey(owner)}|${pathKey(qedSkills)}|${disabledKey}`;
  const cached = !o.force ? profileCache.get(cacheKey) : undefined;
  const cachedSkills = cached && now - cached.at < PROFILE_CACHE_TTL_MS && fs.existsSync(path.join(config, 'skills')) ? cached.skills : undefined;
  const skills = prepareProfileFiles({
    cachedSkills,
    fullAccess: o.fullAccess && !o.readOnly,
    blockedMcps: o.blockedMcps,
    disabledSkills: o.disabledSkills,
    data,
    config,
    cwd: o.cwd,
    owner,
    log: o.log,
    skillsMode: { kind: 'sync', sources: [qedSkills, path.join(owner, 'config', 'skills')] },
  });
  if (!cachedSkills) profileCache.set(cacheKey, { at: now, geminiDir: gemini, skills: [...skills] });
  return { geminiDir: gemini, skills };
}

/**
 * Serialized + cached preparation of `agy-main` (T-275): eliminates Windows `EPERM`/`EBUSY` races when several
 * Antigravity sessions start concurrently.
 */
export function prepareMainProfileSerialized(o: ProfileOptions): Promise<{ geminiDir: string; skills: string[] }> {
  const run = profileChain.then(() => prepareMainProfile(o));
  profileChain = run.catch(() => undefined);
  return run;
}

// Each daemon owns its lock, summary database, credentials and settings. Only durable, per-conversation
// data lives in agy-main so that resume, previous chats, pictures and the subagent readers keep working.
const SHARED_DIRS = ['brain', 'conversations', 'media_cas', 'presence'];

/**
 * Antigravity's default MCP tool call deadline is 3m0s when `timeoutSeconds` is omitted in `mcp_config.json`.
 * Set 2 hours for QED's local MCP bridge (matching `CODEX_QED_MCP_TIMEOUT_SEC`) so long `call_agent` / `wait_agent`
 * calls do not time out at 3 minutes (T-337).
 */
export const AGY_QED_MCP_TIMEOUT_SEC = 7_200;

export async function prepareServerProfile(id: string, port: number, o: ProfileOptions): Promise<string> {
  const env = o.env ?? process.env;
  await prepareMainProfileSerialized(o);
  const root = path.join(agyMainGeminiDir(env), '..', 'servers');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const home = fs.mkdtempSync(path.join(root, 'session-'));
  const gemini = path.join(home, '.gemini');
  const data = path.join(gemini, AGY_APP_DATA_DIR);
  const config = path.join(gemini, 'config');
  try {
    writeFileAtomic(path.join(home, '.qed-server'), id, { mode: 0o600 });
    fs.mkdirSync(data, { recursive: true });
    fs.mkdirSync(config, { recursive: true });
    const link = (src: string, dst: string) => {
      fs.mkdirSync(src, { recursive: true });
      fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
    };
    for (const name of SHARED_DIRS) link(path.join(agyMainData(env), name), path.join(data, name));
    link(path.join(agyMainConfig(env), 'skills'), path.join(config, 'skills'));
    const save = (file: string, obj: unknown) => writeFileAtomic(file, JSON.stringify(obj), { mode: 0o600 });
    save(path.join(data, 'cache', 'onboarding.json'), ONBOARDED);
    save(path.join(data, 'settings.json'), mainSettings({}, o.cwd, readJson(path.join(agyMainData(env), 'settings.json')), o));
    save(path.join(config, 'config.json'), mainConfig({}, o));
    const ownerGemini = o.ownerGemini ?? path.join(os.homedir(), '.gemini');
    const mcp = JSON.parse(mcpConfig(ownerGemini, o)) as Record<string, unknown>;
    const rawServers = mcp.mcpServers && typeof mcp.mcpServers === 'object' && !Array.isArray(mcp.mcpServers)
      ? (mcp.mcpServers as Record<string, unknown>)
      : {};
    const servers = restoreMcpHomeEnv(rawServers, mcpOwnerHomeEnv(env));
    if (port > 0) servers[QED_MCP_SERVER_NAME] = { serverUrl: qedMcpUrl(port, id), timeoutSeconds: AGY_QED_MCP_TIMEOUT_SEC };
    save(path.join(config, 'mcp_config.json'), { ...mcp, mcpServers: servers });
    writeFileAtomic(path.join(config, 'hooks.json'), writableAgyHooks(ownerGemini), { mode: 0o600 });
    return home;
  } catch (e) {
    dropServerProfile(home, env);
    throw e;
  }
}

/** Only the terminal uses this descriptor. The daemon owns its original port, locks and files. */
export function prepareTerminalHome(home: string, descriptor: Record<string, unknown>, port: number): string {
  const terminal = path.join(home, 'terminal');
  const root = path.join(terminal, '.gemini');
  const data = path.join(root, AGY_APP_DATA_DIR);
  fs.mkdirSync(path.join(data, 'daemon'), { recursive: true, mode: 0o700 });
  for (const file of ['config/config.json', 'config/mcp_config.json', 'config/hooks.json', ...['settings.json', 'cache/onboarding.json'].map(n => path.join(AGY_APP_DATA_DIR, n))]) {
    const source = path.join(home, '.gemini', file);
    if (!fs.existsSync(source)) continue;
    writeFileAtomic(path.join(root, file), fs.readFileSync(source, 'utf8'), { mode: 0o600 });
  }
  writeFileAtomic(path.join(data, 'daemon', 'cli-server.json'), JSON.stringify({ ...descriptor, port }), { mode: 0o600 });
  return terminal;
}

export function dropServerProfile(home: string, env: NodeJS.ProcessEnv = process.env): void {
  const root = path.resolve(agyMainGeminiDir(env), '..', 'servers');
  if (pathKey(path.dirname(path.resolve(home))) !== pathKey(root) || !/^session-[a-zA-Z0-9]{6}$/i.test(path.basename(home))) return;
  try {
    const gemini = path.join(home, '.gemini');
    for (const dir of [root, home, gemini, path.join(gemini, 'config'), path.join(gemini, AGY_APP_DATA_DIR)]) {
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return;
    }
    for (const rel of ['config/skills', ...SHARED_DIRS.map((n) => path.join(AGY_APP_DATA_DIR, n))]) {
      const link = path.join(gemini, rel);
      if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(link);
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  } catch { /* the OS may still hold a log */ }
}

/** Reclaim an abandoned server home only if both QED and agy have let go of it. */
export function pruneServerProfiles(liveIds: ReadonlySet<string>, env: NodeJS.ProcessEnv = process.env, now = Date.now()): void {
  const dir = path.resolve(agyMainGeminiDir(env), '..', 'servers');
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!/^session-[a-zA-Z0-9]{6}$/i.test(name)) continue;
    const home = path.join(dir, name);
    try {
      const st = fs.lstatSync(home);
      if (!st.isDirectory() || st.isSymbolicLink() || now - st.mtimeMs < 300_000) continue;
      const marker = path.join(home, '.qed-server');
      if (!fs.lstatSync(marker).isFile() || liveIds.has(fs.readFileSync(marker, 'utf8').trim())) continue;
      const descriptor = path.join(home, '.gemini', AGY_APP_DATA_DIR, 'daemon', 'cli-server.json');
      if (fs.existsSync(descriptor)) {
        const { pid } = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
        if (!Number.isSafeInteger(pid) || pid <= 0) continue;
        try { process.kill(pid, 0); continue; }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
      }
      dropServerProfile(home, env);
    } catch { /* unknown owner, locked or live: leave it until a later start */ }
  }
}

/**
 * Isolated per-subagent Antigravity profile `<QED_HOME>/agy-sub/<sessionId>/.gemini` (T-275):
 * prevents `summary_store` (`conversation_summaries.db` `database is locked` → `corrupt_on_open` wipe),
 * `jetski_state.pbtxt`, and MCP `.json.tmp` sharing violations when 3+ child `agy acp` run in parallel.
 * Skills are linked via directory junction to the cached `agy-main/.gemini/config/skills`.
 */
export function prepareSubagentProfile(
  sessionId: string,
  o: ProfileOptions,
): Promise<{ homeDir: string; geminiDir: string; dataDir: string; skills: string[] }> {
  const run = profileChain.then(() => {
    const env = o.env ?? process.env;
    prepareMainProfile(o);
    const homeDir = agySubagentHome(sessionId, env);
    const geminiDir = agySubagentGeminiDir(sessionId, env);
    const dataDir = path.join(geminiDir, AGY_APP_DATA_DIR);
    const configDir = path.join(geminiDir, 'config');
    const owner = o.ownerGemini ?? path.join(os.homedir(), '.gemini');
    // Mandatory, outside the best-effort profile steps. A cold resume may reuse the same id.
    const access = effectiveAgyAccess(o);
    const readOnly = access !== 'full';
    const hooks = path.join(configDir, 'hooks.json');
    writeIfChanged(hooks, readOnly ? readOnlyHooks() : writableAgyHooks(owner));
    const qedSkills = o.qedSkills ?? path.join(PACKAGE_ROOT, 'skills');
    const subagentSkillsDir = path.join(agyMainConfig(env), 'subagent-skills');
    const sources = [qedSkills, path.join(owner, 'config', 'skills')];
    const subSkills = syncSkills(subagentSkillsDir, sources, o.log, o.disabledSkills, SUBAGENT_OMITTED_QED_SKILLS);
    const skills = prepareProfileFiles({
      data: dataDir,
      config: configDir,
      cwd: o.cwd,
      owner,
      log: o.log,
      readOnly,
      accessLevel: access,
      fullAccess: o.fullAccess,
      blockedMcps: o.blockedMcps,
      disabledSkills: o.disabledSkills,
      skillsMode: {
        kind: 'link',
        target: subagentSkillsDir,
        fallbackSources: sources,
        exclude: SUBAGENT_OMITTED_QED_SKILLS,
      },
    });
    return { homeDir, geminiDir, dataDir, skills: skills.length ? skills : subSkills };
  });
  profileChain = run.catch(() => undefined);
  return run;
}

/**
 * Removes an isolated subagent profile folder (`<QED_HOME>/agy-sub/<sessionId>`).
 * Explicitly unlinks the `config/skills` junction first so `agy-main/.gemini/config/skills` is never touched.
 */
export function dropSubagentProfile(sessionId: string, env: NodeJS.ProcessEnv = process.env): void {
  let homeDir: string;
  try {
    homeDir = agySubagentHome(sessionId, env);
  } catch {
    return;
  }
  if (!fs.existsSync(homeDir)) return;
  const skillsLink = path.join(homeDir, '.gemini', 'config', 'skills');
  try {
    if (fs.lstatSync(skillsLink).isSymbolicLink()) fs.unlinkSync(skillsLink);
  } catch {
    /* not a link or already gone */
  }
  try {
    fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* file still held on Windows: cleaned up on next prune */
  }
}

/** Removes stale non-live subagent profile folders under `<QED_HOME>/agy-sub/`. */
export function pruneSubagentProfiles(
  liveIds: ReadonlySet<string>,
  env: NodeJS.ProcessEnv = process.env,
  maxAgeMs = SUBAGENT_PRUNE_AGE_MS,
  now = Date.now(),
): void {
  const dir = agySubagentsDir(env);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (liveIds.has(name)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isDirectory()) continue;
      if (now - st.mtimeMs < maxAgeMs) continue;
    } catch {
      continue;
    }
    dropSubagentProfile(name, env);
  }
}
