/**
 * What a board's session on Codex is started with (T-229): a free local port for its app-server, the spec of
 * `qed codex-host` (host.ts), the pty's command line and environment, the parameters of its thread.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LARGE_OUTPUT_READ_RULE, QED_MCP_ALL_TOOLS, QED_MCP_CHILD_TOOLS, QED_MCP_SERVER_NAME, SUBAGENT_DEPTH_MAX, SUBAGENT_READONLY_WARNING, SUBAGENT_SANDBOX_RULE, qedMcpUrl, qedSubagentRule, sessionEnvFor, type OptionalSkillName, type SessionInfo, type SubagentAccessLevel } from '../../shared/api.js';
import { storageRoutingRule, type ResolvedStorageDirs } from '../../shared/homeguard.js';
import { selfCommand } from '../../shared/self.js';
import { writeFileAtomic } from '../../shared/store.js';
import { agentNetworkEnv, type AgentNetwork } from '../providers/agent-network.js';
import { codexProviderId } from '../providers/codex.js';
import { freePort, styleInstructions, stylePrompt } from '../agent/launch.js';
import { scrubEnv } from '../sessionenv.js';
import { codexCommand } from './bin.js';
import type { CodexHostSpec } from './host.js';
import { codexHostDir, hostFiles, type ThreadParams } from './session.js';

/** The common parts of a driven agent's launch (T-249, src/server/agent/launch.ts), where they were before. */
export { freePort, styleInstructions, stylePrompt };

/** Codex's terminal never asks to update itself (an Enter of the board's input would run `npm install -g`; 18.11). */
export const TUI_ARGS = ['-c', 'check_for_update_on_startup=false'];

/** Built-in Codex features that can attach app/plugin MCP servers outside `[mcp_servers.*]` (T-349). */
export const CODEX_READONLY_FEATURE_FLAGS = [
  '-c', 'features.apps=false',
  '-c', 'features.plugins=false',
  '-c', 'features.remote_plugin=false',
  '-c', 'features.skill_mcp_dependency_install=false',
] as const;

/**
 * Per-session flags disabling Codex's built-in subagents (v1 + v2) when `board_subagents` is enabled (T-373).
 * Passed only to `codex app-server` (`serverArgs`), never to `codex resume --remote` (`tuiArgs`, D-2026-12-22-T339).
 * Verified on codex-cli 0.177.3: `[agents].enabled = false` disables subagent tools even when the model selects a
 * subagent version, unless `[features].multi_agent_v2` is enabled; clearing both feature flags covers v1/v2 and
 * user `config.toml` overrides while keeping direct tools (`image_generation`, `web_search`, MCP `qed`) intact.
 */
export const CODEX_DISABLE_SUBAGENTS_FLAGS = [
  '-c', 'agents.enabled=false',
  '-c', 'features.multi_agent=false',
  '-c', 'features.multi_agent_v2=false',
] as const;

/**
 * Ask Codex for its merged configuration, including project servers, with the same read-only feature flags that
 * `codex app-server` receives (T-349, T-430). Querying without `CODEX_READONLY_FEATURE_FLAGS` would include
 * plugin-provided MCP servers (e.g. `codex_app`, `cua_repl`) absent from `config.toml`, causing
 * `-c mcp_servers.<name>.enabled=false` to fail `app-server` startup with `invalid transport`.
 */
export async function readOnlyMcpArgs(cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const cmd = codexCommand(env);
  if (cmd.shell) {
    throw new Error('Не удалось безопасно проверить список MCP в Codex (оболочка cmd/sh не поддерживается для чтения) → переустанови Codex CLI');
  }
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(cmd.file, [...cmd.pre, ...CODEX_READONLY_FEATURE_FLAGS, 'mcp', 'list', '--json'], {
      cwd, env, windowsHide: true, encoding: 'utf8', timeout: 15_000,
    }));
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { killed?: boolean; stderr?: string };
    const timedOut = err.killed === true || err.code === 'ETIMEDOUT';
    const detail = timedOut
      ? 'таймаут 15 с'
      : String(err.stderr || err.message || 'ошибка запуска').replace(/\s+/g, ' ').trim().slice(0, 160);
    throw new Error(`Не удалось получить список MCP в Codex (codex mcp list --json: ${detail}) → проверь настройки MCP и повтори запуск`);
  }
  let list: unknown;
  try {
    list = JSON.parse(stdout);
  } catch {
    throw new Error('Не удалось разобрать список MCP в Codex (некорректный JSON от codex mcp list --json) → проверь настройки MCP');
  }
  if (!Array.isArray(list)) {
    throw new Error('Не удалось проверить список MCP в Codex (codex mcp list --json вернул не массив) → проверь настройки MCP');
  }
  const names = new Set<string>();
  for (const row of list) {
    const name = row && typeof row === 'object' ? (row as { name?: unknown }).name : undefined;
    if (typeof name !== 'string' || !name.trim()) {
      throw new Error('Не удалось отключить MCP в Codex (в списке codex mcp list --json есть сервер без имени) → проверь настройки MCP');
    }
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      throw new Error(`Не удалось отключить MCP-сервер «${name}» через флаг -c Codex (имя содержит неподдерживаемые символы) → отключи его вручную в config.toml`);
    }
    names.add(name);
  }
  return [...CODEX_READONLY_FEATURE_FLAGS, ...[...names].flatMap(name => ['-c', `mcp_servers.${name}.enabled=false`])];
}

/** Disable only configured servers. An unknown transport would prevent app-server from starting. */
export function disabledMcpArgs(names: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): string[] {
  if (!names.length) return [];
  const blocked = new Set(names.map((s) => s.toLowerCase()));
  const home = env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  const file = path.join(home, 'config.toml');
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const args: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*\[\s*mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*(?:\]|\.)/.exec(line);
    if (!m) continue;
    const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    const low = raw.toLowerCase();
    if (!blocked.has(low) || seen.has(raw)) continue;
    seen.add(raw);
    const key = /^[A-Za-z0-9_-]+$/.test(raw) ? raw : JSON.stringify(raw);
    args.push('-c', `mcp_servers.${key}.enabled=false`);
  }
  return args;
}

/** Tool call timeout (seconds) for QED's built-in MCP bridge in Codex (`call_agent` / `wait_agent` can run for up to an hour). */
export const CODEX_QED_MCP_TIMEOUT_SEC = 7_200;

/**
 * Per-session `-c mcp_servers.qed.*` flags for `codex app-server` (T-307, T-391): connects Codex to QED's built-in
 * Streamable HTTP MCP bridge. Only full mode preapproves the bridge's tools. When `readOnlyChild` is true, preapproves
 * only the upward-only `reply_to_parent` tool (the server itself exposes no other tools in read-only/sandbox mode).
 */
export function qedCodexMcpArgs(port: number, sessionId: string, full = false, readOnlyChild = false): string[] {
  if (!Number.isInteger(port) || port <= 0 || !sessionId) return [];
  const url = qedMcpUrl(port, sessionId);
  const args: string[] = [
    '-c',
    `mcp_servers.${QED_MCP_SERVER_NAME}.url=${JSON.stringify(url)}`,
    '-c',
    `mcp_servers.${QED_MCP_SERVER_NAME}.enabled=true`,
    '-c',
    `mcp_servers.${QED_MCP_SERVER_NAME}.tool_timeout_sec=${CODEX_QED_MCP_TIMEOUT_SEC}`,
  ];
  if (readOnlyChild) {
    for (const tool of QED_MCP_CHILD_TOOLS) {
      args.push('-c', `mcp_servers.${QED_MCP_SERVER_NAME}.tools.${tool}.approval_mode="approve"`);
    }
  } else if (full) {
    for (const tool of QED_MCP_ALL_TOOLS) {
      args.push('-c', `mcp_servers.${QED_MCP_SERVER_NAME}.tools.${tool}.approval_mode="approve"`);
    }
  }
  return args;
}

export interface CodexHostSpecOptions {
  headless?: boolean;
  /** extra `-c` overrides for `codex resume --remote` (QED providers, T-231; never permission overrides or server MCPs) */
  tuiArgs?: readonly string[];
}

/**
 * Writes the host's spec (and clears a thread file left from before): its path. `serverArgs` go only to
 * `codex app-server` (providers, `sandbox_mode`, `approval_policy`, MCP flags); `opts.tuiArgs` go after `TUI_ARGS`
 * to `codex resume --remote` (only QED provider overrides, T-231 — codex-cli 0.177+ rejects permission overrides on
 * remote resume).
 */
export function writeHostSpec(
  id: string,
  port: number,
  serverArgs: readonly string[] = [],
  opts: CodexHostSpecOptions = {},
): string {
  const files = hostFiles(id);
  fs.mkdirSync(codexHostDir(), { recursive: true });
  try {
    fs.rmSync(files.thread, { force: true });
    fs.rmSync(files.ack, { force: true });
  } catch {
    /* none */
  }
  const spec: CodexHostSpec = {
    port,
    threadFile: files.thread,
    serverArgs: [...serverArgs],
    tuiArgs: [...TUI_ARGS, ...(opts.tuiArgs ?? [])],
    log: files.log,
    ...(opts.headless ? { headless: true } : {}),
  };
  writeFileAtomic(files.spec, JSON.stringify(spec, null, 2));
  return files.spec;
}

/** Removes Codex host spec/state files when a launch aborts or fails before the host process starts (T-427). */
export function dropHostFiles(id: string): void {
  const files = hostFiles(id);
  for (const f of [files.spec, files.thread, files.ack]) {
    try {
      fs.rmSync(f, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/** The pty's command line: this CLI's `codex-host`. Env `QED_PTY_CMD` (+ JSON `QED_PTY_ARGS`) replaces it (tests). */
export function hostLaunch(specFile: string, env: NodeJS.ProcessEnv = process.env): { file: string; args: string[] } {
  if (env.QED_PTY_CMD) {
    let args: string[] = [];
    try {
      const parsed = env.QED_PTY_ARGS ? (JSON.parse(env.QED_PTY_ARGS) as unknown) : [];
      if (Array.isArray(parsed)) args = parsed.map(String);
    } catch {
      args = [];
    }
    return { file: env.QED_PTY_CMD, args: [...args, 'codex-host', '--spec', specFile] };
  }
  const [file, ...pre] = selfCommand();
  return { file, args: [...pre, 'codex-host', '--spec', specFile] };
}

/**
 * The pty's environment: the server's, cleaned of Claude Code's nesting marks, + the session's QED variables (its
 * hooks — run by the server — and the `qed` commands Codex runs see the task and the board) + `CLAUDE_CODE_SESSION_ID`
 * = the session's id: `qed start` and the skills read the session by it (src/core/fsm.ts, skills/*), as in Claude Code.
 * `QED_MODEL=codex` (T-241): the draft of a record a session on Codex writes says Codex wrote it, not Claude.
 */
export function hostEnv(
  info: Pick<SessionInfo, 'task' | 'session_id' | 'cwd' | 'parent_session' | 'subagent_depth'>,
  port: number,
  base: NodeJS.ProcessEnv = process.env,
  network?: string | AgentNetwork,
): NodeJS.ProcessEnv {
  const env = agentNetworkEnv(scrubEnv(base), 'codex', network);
  return {
    ...env,
    ...sessionEnvFor(info.task, info.session_id, port, info.cwd),
    ...(info.parent_session ? { QED_SUBAGENT: '1', QED_SUBAGENT_DEPTH: String(info.subagent_depth ?? 1) } : {}),
    CLAUDE_CODE_SESSION_ID: info.session_id,
    QED_MODEL: 'codex',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  };
}

/**
 * When a Codex session runs on a profile with `layout_switch` or `send_mode=file`, native `spawnAgent` cannot
 * intercept or transform subagent prompts via PreToolUse (codex-cli skips PreToolUse for collab tools).
 * Route delegation to QED live subagents so children inherit the profile and receive transformed prompts (T-367).
 */
export const CODEX_PROFILE_SUBAGENT_RULE =
  'QED: текущий профиль использует смену раскладки и/или отправку сообщений через файл. Не запускай встроенных субагентов Codex (`spawnAgent`) — для делегирования задач используй только живых субагентов QED через MCP `qed` (`call_agent`, `start_agent`, `wait_agent`) или команду `qed agent`, чтобы субагент унаследовал профиль и получил задание в нужном формате.';

/**
 * Injected into Codex `developerInstructions` on Windows when no WSL distribution is installed (T-410):
 * avoids thousands of repeated `shell="bash"` / WSL spawn failures by routing commands straight to PowerShell.
 */
export const CODEX_WIN_NO_WSL_RULE =
  'Windows без WSL: используй только PowerShell (pwsh/powershell); не передавай shell="bash" и не вызывай wsl/bash.';

export interface CodexStorageInstructionOptions {
  dirs: Pick<ResolvedStorageDirs, 'home' | 'projectsDir' | 'reportsDir' | 'scratchDir'>;
  protectHomeRoot: boolean;
}

/**
 * The thread of a session: its folder, model (of a QED provider — with that provider, T-231), the style's
 * instructions, profile instructions (T-283), CLAUDE.md read as AGENTS.md where there is none.
 */
export function threadParams(
  info: Pick<SessionInfo, 'cwd' | 'codex_model' | 'codex_provider' | 'answer_style' | 'parent_session' | 'subagent_depth'>,
  home?: string,
  sandbox?: ThreadParams['sandbox'],
  profilePrompt?: string,
  rolesPrompt?: string,
  catalogFile?: string,
  disabledSkills?: readonly OptionalSkillName[],
  customDelivery = false,
  boardSubagents = true,
  storage?: CodexStorageInstructionOptions,
  accessLevel?: SubagentAccessLevel,
  eventDriven?: boolean,
  windowsNoWsl = false,
): ThreadParams {
  // live child subagents return detailed technical answers to their parent rather than owner-facing answer styles
  const canSubagent = sandbox !== 'read-only' && (info.subagent_depth ?? 0) < SUBAGENT_DEPTH_MAX;
  const accessRule =
    info.parent_session && accessLevel === 'read-only'
      ? SUBAGENT_READONLY_WARNING
      : info.parent_session && accessLevel === 'sandbox'
        ? SUBAGENT_SANDBOX_RULE
        : undefined;
  const ruleOpts = eventDriven !== undefined ? { eventDriven } : undefined;
  const parts = [
    accessRule,
    info.parent_session
      ? boardSubagents && canSubagent
        ? qedSubagentRule(true, ruleOpts)
        : undefined
      : qedSubagentRule(boardSubagents, ruleOpts),
    customDelivery && canSubagent ? CODEX_PROFILE_SUBAGENT_RULE : undefined,
    windowsNoWsl ? CODEX_WIN_NO_WSL_RULE : undefined,
    LARGE_OUTPUT_READ_RULE,
    storage && sandbox !== 'read-only' ? storageRoutingRule(storage.dirs, storage.protectHomeRoot) : undefined,
    info.parent_session ? undefined : stylePrompt(info.answer_style, home, disabledSkills),
    profilePrompt?.trim() ? `Дополнительные инструкции профиля (QED):\n${profilePrompt.trim()}` : undefined,
    // the agent roles (T-293): in the thread's instructions they live through Codex's compaction
    !info.parent_session && rolesPrompt?.trim() ? rolesPrompt.trim() : undefined,
  ].filter((x): x is string => !!x);
  const developerInstructions = parts.length ? parts.join('\n\n') : undefined;
  return {
    cwd: info.cwd,
    ...(info.codex_model ? { model: info.codex_model } : {}),
    ...(info.codex_provider && info.codex_model ? { modelProvider: codexProviderId(info.codex_provider) } : {}),
    ...(developerInstructions ? { developerInstructions } : {}),
    ...(sandbox ? { sandbox } : {}),
    // Codex reads CLAUDE.md where no AGENTS.md is;
    // QED provider threads also get a per-session catalog so Codex honors real model context windows > 272K (T-323)
    config: {
      project_doc_fallback_filenames: ['CLAUDE.md'],
      ...(info.codex_provider && catalogFile ? { model_catalog_json: catalogFile } : {}),
    },
  };
}
