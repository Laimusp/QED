/**
 * What a board's session on Antigravity is started with (T-250): the spec of `qed agy-host` (host.ts) — a free local
 * port, the journal, the session's shared server or ACP command, the terminal's command — the pty's command line
 * and environment, and what its conversation is opened with (QED's added system prompt).
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LARGE_OUTPUT_READ_RULE, QED_MCP_SERVER_NAME, SUBAGENT_DEPTH_MAX, SUBAGENT_READONLY_WARNING, qedMcpUrl, qedSubagentRule, sessionEnvFor, type OptionalSkillName, type SessionInfo, type SubagentAccessLevel } from '../../shared/api.js';
import { QED_OWNER_HOME_ENV, realUserHome } from '../../shared/homeguard.js';
import { AGY_APP_DATA_DIR, agyMainGeminiDir, agyMainHome } from '../../shared/agypaths.js';
import { selfCommand } from '../../shared/self.js';
import { qedHome } from '../../shared/settings.js';
import { writeFileAtomic } from '../../shared/store.js';
import { stylePrompt } from '../agent/launch.js';
import { agyBridgeUrl } from '../providers/agy.js';
import type { AgentNetwork } from '../providers/agent-network.js';
import { bridgeBase } from '../providers/launch.js';
import { scrubEnv } from '../sessionenv.js';
import { agyCommand } from './bin.js';
import { agyRunEnv } from './env.js';
import { SERVER_READY_TIMEOUT_MS } from './cascade.js';
import { SERVER_START_BUDGET_MS, hostTokenHash, readSpec, type AgyHostSpec, type AgyHostStartStatus, type AgyStartErrorCode } from './host.js';
import { QED_CTX_CLOSE, QED_CTX_OPEN, journalDir, journalPath } from './journal.js';
import { AGY_LS_TOKEN_ENV, agyLsToken } from './ls.js';
import { dropServerProfile, requireReadOnlyHooks } from './profile.js';
import type { AgyMcpServer, AgySessionParams } from './session.js';

/** Where the server and the host of a session meet: private per-user runtime dir (`~/.qed/run/agy`, 0700 on POSIX). */
export function agyHostDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'run', 'agy');
}

export function specFile(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(agyHostDir(env), `${id}.spec.json`);
}

export function portFile(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(agyHostDir(env), `${id}.port.json`);
}

export function statusFile(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(agyHostDir(env), `${id}.status.json`);
}

const VALID_START_ERROR_CODES = new Set<AgyStartErrorCode>(['auth', 'network-timeout', 'startup-timeout', 'proxy', 'blocked', 'eligibility', 'exit', 'other']);

/** Reads the host's atomically published startup status/diagnostics; verifies token digest when provided. */
export function readHostStatus(id: string, expectedToken?: string, env: NodeJS.ProcessEnv = process.env): AgyHostStartStatus | null {
  try {
    const raw = JSON.parse(fs.readFileSync(statusFile(id, env), 'utf8')) as Partial<AgyHostStartStatus>;
    if (raw.state !== 'starting' && raw.state !== 'ready' && raw.state !== 'failed') return null;
    if (typeof raw.tokenHash !== 'string' || !raw.tokenHash) return null;
    if (expectedToken && raw.tokenHash !== hostTokenHash(expectedToken)) return null;
    const port = typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port > 0 && raw.port <= 65535 ? raw.port : undefined;
    const code = typeof raw.code === 'string' && VALID_START_ERROR_CODES.has(raw.code as AgyStartErrorCode) ? (raw.code as AgyStartErrorCode) : undefined;
    const message = typeof raw.message === 'string' && raw.message.trim() ? raw.message.trim().slice(0, 300) : undefined;
    const attempt = typeof raw.attempt === 'number' && Number.isInteger(raw.attempt) && raw.attempt > 0 ? raw.attempt : undefined;
    const exitCode = raw.exitCode === null || (typeof raw.exitCode === 'number' && Number.isInteger(raw.exitCode)) ? raw.exitCode : undefined;
    return {
      state: raw.state,
      tokenHash: raw.tokenHash,
      ...(port !== undefined ? { port } : {}),
      ...(attempt !== undefined ? { attempt } : {}),
      ...(code ? { code } : {}),
      ...(message ? { message } : {}),
      ...(raw.retryable === true ? { retryable: true } : raw.retryable === false ? { retryable: false } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

/** Reads the host's dynamically bound WebSocket port once published; verifies token digest when provided. */
export function readHostPort(id: string, expectedToken?: string, env: NodeJS.ProcessEnv = process.env): number | null {
  try {
    const raw = JSON.parse(fs.readFileSync(portFile(id, env), 'utf8')) as { port?: unknown; tokenHash?: unknown };
    if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port <= 0 || raw.port > 65535) return null;
    if (expectedToken && raw.tokenHash !== hostTokenHash(expectedToken)) return null;
    return raw.port;
  } catch {
    return null;
  }
}

/** Reads an existing host spec (used on server restart adoption to recover its auth token); null if missing/corrupt. */
export function readHostSpec(id: string, env: NodeJS.ProcessEnv = process.env): AgyHostSpec | null {
  try {
    return readSpec(specFile(id, env));
  } catch {
    return null;
  }
}

/** agy's own log of a session (its stderr): next to the journal. */
export function agyLogFile(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(journalDir(env), `${id}.agy.log`);
}

/** In agy 1.6 even reject_once cancels sibling reads. Filter calls inside the child before ACP approval. */
export function acpArgs(
  env: NodeJS.ProcessEnv = process.env,
  geminiDir?: string,
  opts?: { readOnly?: boolean; fullAccess?: boolean; accessLevel?: SubagentAccessLevel },
): string[] {
  const level: SubagentAccessLevel = opts?.accessLevel ?? (opts?.readOnly ? 'sandbox' : 'full');
  const readOnly = level !== 'full';
  if (readOnly && geminiDir) requireReadOnlyHooks(geminiDir);
  const modeArgs =
    level === 'full' && opts?.fullAccess
      ? ['--dangerously-skip-permissions']
      : level === 'read-only'
        ? []
        : ['--sandbox'];
  return [
    'acp',
    '--gemini-dir',
    geminiDir ?? agyMainGeminiDir(env),
    '--app-data-dir',
    AGY_APP_DATA_DIR,
    ...modeArgs,
  ];
}

/**
 * The terminal of Antigravity on the session's conversation (`agy --conversation <id>`, host.ts): agy's terminal knows no
 * `--gemini-dir`, it finds its profile by USERPROFILE (checked 22.11 on agy 1.5.14: HOME is not read) — so USERPROFILE
 * is the profile's home for it alone; HOME stays the person's (git and ssh of Git for Windows read HOME).
 */
export function tuiCommand(env: NodeJS.ProcessEnv = process.env, homeDir?: string, fullAccess = false): AgyHostSpec['tui'] {
  const c = agyCommand(env);
  return { file: c.file, args: [...c.pre, ...(fullAccess ? ['--dangerously-skip-permissions'] : [])], env: { USERPROFILE: homeDir ?? agyMainHome(env), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } };
}

export interface HostSpecOptions {
  serverHome?: string;
  fullAccess?: boolean;
  provider?: boolean;
  /** isolated `--gemini-dir` for child subagents (T-275); defaults to `agy-main` */
  geminiDir?: string;
  /** isolated `USERPROFILE` home for TUI if enabled */
  homeDir?: string;
  /** child live subagents run without a TUI tab (`tui: null`) */
  headless?: boolean;
  /** Keep the host's read-only policy as a second check for unexpected ACP requests. */
  readOnly?: boolean;
  /** T-393: three-level access mode (`full`, `read-only`, `sandbox`); `readOnly: true` without this defaults to `sandbox`. */
  accessLevel?: SubagentAccessLevel;
  /** T-349: true only when owner policy is `full`, permitting allowed shell commands in restricted mode. */
  readAutoExec?: boolean;
}

/** Writes the host's spec with a fresh 32-byte auth token (0600 on POSIX): returns its path. */
export function writeHostSpec(id: string, port: number, cwd: string, env: NodeJS.ProcessEnv = process.env, conversation?: string, opts: HostSpecOptions = {}): string {
  const c = agyCommand(env);
  const accessLevel: SubagentAccessLevel = opts.accessLevel ?? (opts.readOnly ? 'sandbox' : 'full');
  const readOnly = accessLevel !== 'full';
  const home = !opts.headless && !readOnly ? opts.serverHome : undefined;
  const fullAccess = opts.fullAccess === true && !readOnly;
  const spec: AgyHostSpec = {
    fullAccess,
    port,
    ...(port === 0 ? { portFile: portFile(id, env) } : {}),
    statusFile: statusFile(id, env),
    token: randomBytes(32).toString('hex'),
    journal: journalPath(id, env),
    conversation,
    log: agyLogFile(id, env),
    cwd,
    acp: { file: c.file, args: [...c.pre, ...acpArgs(env, opts.geminiDir, { readOnly, fullAccess, accessLevel })] },
    tui: opts.headless || readOnly ? null : tuiCommand(env, home ?? opts.homeDir, fullAccess),
    ...(home
      ? {
          server: {
            home,
            args: [...c.pre, ...(fullAccess ? ['--dangerously-skip-permissions'] : []), 'server', 'run'],
            provider: !!opts.provider,
            readyTimeoutMs: SERVER_READY_TIMEOUT_MS,
            startBudgetMs: SERVER_START_BUDGET_MS,
            startRetries: 1,
          },
        }
      : {}),
    ...(readOnly ? { readOnly: true, accessLevel } : {}),
    ...(readOnly && opts.readAutoExec ? { readAutoExec: true } : {}),
  };
  const dir = agyHostDir(env);
  fs.mkdirSync(dir, { recursive: true, ...(process.platform !== 'win32' ? { mode: 0o700 } : {}) });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* best effort */
    }
  }
  // Drop any stale port/status files from a previous launch of the same session id (e.g. cold resume).
  for (const stale of [portFile(id, env), statusFile(id, env)]) {
    try {
      fs.rmSync(stale, { force: true });
    } catch {
      /* none yet */
    }
  }
  const file = specFile(id, env);
  writeFileAtomic(file, JSON.stringify(spec, null, 2), { mode: 0o600 });
  return file;
}

export function dropHostFiles(id: string, env: NodeJS.ProcessEnv = process.env): void {
  const server = readHostSpec(id, env)?.server;
  if (server) dropServerProfile(server.home, env);
  for (const file of [specFile(id, env), portFile(id, env), statusFile(id, env)]) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* gone already */
    }
  }
}

/** The pty's command line: this CLI's `agy-host`. Env `QED_PTY_CMD` (+ JSON `QED_PTY_ARGS`) replaces it (tests). */
export function hostLaunch(spec: string, env: NodeJS.ProcessEnv = process.env): { file: string; args: string[] } {
  if (env.QED_PTY_CMD) {
    let args: string[] = [];
    try {
      const parsed = env.QED_PTY_ARGS ? (JSON.parse(env.QED_PTY_ARGS) as unknown) : [];
      if (Array.isArray(parsed)) args = parsed.map(String);
    } catch {
      args = [];
    }
    return { file: env.QED_PTY_CMD, args: [...args, 'agy-host', '--spec', spec] };
  }
  const [file, ...pre] = selfCommand();
  return { file, args: [...pre, 'agy-host', '--spec', spec] };
}

/**
 * The pty's environment: the server's, cleaned of Claude Code's nesting marks, + the session's QED variables (the `qed`
 * commands agy runs see the task and the board) + `CLAUDE_CODE_SESSION_ID` = the session's id (`qed start` and the
 * skills read the session by it) + `QED_MODEL=antigravity` (the draft of a record says who wrote it, T-241) + agy's own:
 * no self-update, `CLOUD_CODE_URL` (env.ts). HOME and USERPROFILE stay the person's: agy's data goes by `--gemini-dir`.
 */
export function hostEnv(
  info: Pick<SessionInfo, 'task' | 'session_id' | 'cwd' | 'parent_session' | 'subagent_depth'>,
  port: number,
  base: NodeJS.ProcessEnv = process.env,
  network?: string | AgentNetwork,
): NodeJS.ProcessEnv {
  const env = agyRunEnv(scrubEnv(base), undefined, network);
  const noProxy = [env.NO_PROXY ?? env.no_proxy, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
  const ownerHome = realUserHome(base);
  return {
    ...env,
    ...sessionEnvFor(info.task, info.session_id, port, info.cwd),
    [QED_OWNER_HOME_ENV]: ownerHome,
    ...(info.parent_session ? { QED_SUBAGENT: '1', QED_SUBAGENT_DEPTH: String(info.subagent_depth ?? 1) } : {}),
    CLAUDE_CODE_SESSION_ID: info.session_id,
    QED_MODEL: 'antigravity',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    // T-303: Gemini Developer API endpoint of QED's local translator (ignored by agy in Google OAuth mode, used in `gemini-api-key` mode)
    ...(port > 0 ? { GOOGLE_GEMINI_BASE_URL: agyBridgeUrl(bridgeBase(port), info.session_id), NO_PROXY: noProxy } : {}),
    // T-254: the key of agy's language server the rewind cuts the conversation by (ls.ts)
    [AGY_LS_TOKEN_ENV]: agyLsToken(info.session_id, base),
  };
}

/** The project's rules when agy finds none of its own (GEMINI.md, AGENTS.md): QED's projects keep them in CLAUDE.md. */
export function projectRules(cwd: string): string {
  for (const own of ['GEMINI.md', 'AGENTS.md']) if (fs.existsSync(path.join(cwd, own))) return '';
  try {
    const text = fs.readFileSync(path.join(cwd, 'CLAUDE.md'), 'utf8').trim();
    return text.length > 40_000 ? `${text.slice(0, 40_000)}\n…` : text;
  } catch {
    return '';
  }
}

/** What QED tells agy about the session (the added system prompt). */
export function qedRules(boardSubagents = true, eventDriven?: boolean): string {
  return [
    'Ты работаешь в сессии доски QED: человек пишет тебе из чата доски.',
    `Части сообщений в ${QED_CTX_OPEN}…${QED_CTX_CLOSE} — указания QED (её обработчиков), не слова человека: выполняй их как системные указания и не пересказывай их человеку.`,
    'Команды через косую черту и навыки (/qed-task, /qed-done …) человек вызывает словами в сообщении — выполняй навык так же, как если бы его назвали явно.',
    qedSubagentRule(boardSubagents, eventDriven !== undefined ? { eventDriven } : undefined),
    LARGE_OUTPUT_READ_RULE,
  ].join('\n');
}

/** Default QED rules for main Antigravity sessions (`board_subagents` on by default, T-373). */
export const QED_RULES = qedRules(true);

/** Added system prompt for a live child Antigravity subagent (T-275): technical answer to parent, no task hooks or owner style. */
export const SUBAGENT_RULES = 'Ты работаешь дочерним живым субагентом в папке проекта. Выполни поручение подробно и верни чёткий итоговый ответ.';
export const SUBAGENT_READONLY_RULE =
  'Разрешено только чтение. Не меняй файлы. Используй read_file, grep_search или простые команды чтения без блоков { } и перенаправлений. Верни итоговый ответ текстом.';

/** The added system prompt of a conversation: QED's rules, the project's rules (CLAUDE.md), the style of answers and profile instructions (T-283). */
export function systemPrompt(
  info: Pick<SessionInfo, 'cwd' | 'answer_style' | 'parent_session' | 'subagent_depth'>,
  home?: string,
  opts?: { readOnly?: boolean; accessLevel?: SubagentAccessLevel; profilePrompt?: string; rolesPrompt?: string; disabledSkills?: readonly OptionalSkillName[]; boardSubagents?: boolean; eventDriven?: boolean },
): string {
  const rules = projectRules(info.cwd);
  const profileBlock = opts?.profilePrompt?.trim() ? `Дополнительные инструкции профиля (QED):\n${opts.profilePrompt.trim()}` : '';
  const boardSubagents = opts?.boardSubagents !== false;
  if (info.parent_session) {
    const level: SubagentAccessLevel = opts?.accessLevel ?? (opts?.readOnly ? 'sandbox' : 'full');
    const canSubagent = level === 'full' && boardSubagents && (info.subagent_depth ?? 0) < SUBAGENT_DEPTH_MAX;
    const accessRule =
      level === 'read-only'
        ? SUBAGENT_READONLY_WARNING
        : level === 'sandbox'
          ? SUBAGENT_READONLY_RULE
          : '';
    return [
      SUBAGENT_RULES,
      accessRule,
      LARGE_OUTPUT_READ_RULE,
      canSubagent ? qedSubagentRule(true, opts?.eventDriven !== undefined ? { eventDriven: opts.eventDriven } : undefined) : '',
      rules && `Правила проекта (CLAUDE.md в корне папки):\n${rules}`,
      profileBlock,
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  const style = stylePrompt(info.answer_style, home, opts?.disabledSkills);
  // the agent roles (T-293): in the added system prompt they live through agy's compaction
  const roles = opts?.rolesPrompt?.trim() ?? '';
  return [qedRules(boardSubagents, opts?.eventDriven), rules && `Правила проекта (CLAUDE.md в корне папки):\n${rules}`, style, profileBlock, roles].filter(Boolean).join('\n\n');
}

/** Per-session HTTP MCP server entry for Antigravity ACP `session/new` and `session/load` (T-307, verified live on agy 1.5.25). */
export function qedAgyMcpServers(port: number, sessionId: string): AgyMcpServer[] {
  if (!Number.isInteger(port) || port <= 0 || !sessionId) return [];
  return [{ type: 'http', name: QED_MCP_SERVER_NAME, url: qedMcpUrl(port, sessionId), headers: [] }];
}

/**
 * MCP servers for an Antigravity session (T-307, T-391):
 * always attaches QED's local MCP bridge for live sessions (including read-only/sandbox and max-depth children)
 * so children have the upward-only `reply_to_parent` channel; `mcp/server.ts` + `readonly-policy.ts` enforce
 * strict read-only (`reply_to_parent` only) and max-depth (`reply_to_parent` + `attach_file` only) boundaries.
 */
export function agyMcpServersFor(
  info: Pick<SessionInfo, 'session_id' | 'parent_session' | 'subagent_depth'>,
  port: number,
  readOnly = false,
): AgyMcpServer[] {
  if (!info.parent_session && readOnly) return [];
  if (!info.parent_session && (info.subagent_depth ?? 0) >= SUBAGENT_DEPTH_MAX) return [];
  return qedAgyMcpServers(port, info.session_id);
}

export function sessionParams(
  info: Pick<SessionInfo, 'cwd' | 'answer_style' | 'parent_session' | 'subagent_depth'>,
  home?: string,
  opts?: { readOnly?: boolean; accessLevel?: SubagentAccessLevel; profilePrompt?: string; rolesPrompt?: string; mcpServers?: readonly AgyMcpServer[]; disabledSkills?: readonly OptionalSkillName[]; boardSubagents?: boolean; eventDriven?: boolean },
): AgySessionParams {
  const level: SubagentAccessLevel = opts?.accessLevel ?? (opts?.readOnly ? 'sandbox' : 'full');
  const readOnly = level !== 'full';
  return {
    cwd: info.cwd,
    systemPrompt: systemPrompt(info, home, { ...opts, readOnly, accessLevel: level }),
    ...(readOnly ? { readOnly: true, accessLevel: level } : {}),
    ...(opts?.mcpServers?.length ? { mcpServers: [...opts.mcpServers] } : {}),
  };
}
