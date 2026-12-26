/**
 * The environment of a board's session Claude Code (moved out of sessions.ts for T-163): `qed agent` builds an agent's
 * the same way without loading the server, the pty and the chat.
 */
import fs from 'node:fs';
import path from 'node:path';
import { claudeHome } from '../shared/journal.js';
import { SUBAGENT_ENV, SUBAGENT_UNSET } from './subagents.js';
import { agentNetworkEnv, type AgentNetwork } from './providers/agent-network.js';
import { withKeyHelper } from './providers/launch.js';

/**
 * Env keys Claude Code sets in the subprocesses it spawns to mark nesting (https://code.claude.com/docs/en/env-vars).
 * A `qed serve` started from a Claude Code terminal would pass them to the `claude` in the pty, which would then
 * treat itself as a child session (no --resume history, foreign CLAUDE_CODE_SESSION_ID in hooks).
 * User configuration such as CLAUDE_CODE_USE_BEDROCK / CLAUDE_CODE_EFFORT_LEVEL / CLAUDE_EFFORT is kept on purpose
 * (an effort chosen in the board's settings replaces CLAUDE_CODE_EFFORT_LEVEL — `chatEffortEnv`, settings.ts).
 */
export const SCRUB_ENV_KEYS = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_REMOTE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_PID',
  // the messaging channel and the attended flag of the session that started the server, not of the ones it starts
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ATTENDED',
  // a server started inside a QED session must not mute the hooks of the sessions it spawns
  'QED_HOOK_SKIP',
  // …nor pass subagent flags of a parent child session to unrelated sessions
  'QED_SUBAGENT',
  'QED_SUBAGENT_DEPTH',
  'QED_SUBAGENT_ACCESS',
  // …nor tie a chat without a task to its own task (a task session gets QED_TASK anew from sessionEnvFor)
  'QED_TASK',
  'QED_CWD',
  'QED_READ_AUTO_EXEC',
  // a server started from a Windows Terminal tab must not tell Claude Code it runs there: Claude would then ask for
  // extended keys, and a newer ConPTY would turn the line feed QED sends for Ctrl+Enter into «send now»
  'WT_SESSION',
  'WT_PROFILE_ID',
] as const;

export function scrubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of SCRUB_ENV_KEYS) delete out[k];
  return out;
}

/**
 * Claude Code's fullscreen renderer for a board's session (T-208): the board's terminal is built for it — the finger is
 * its mouse (T-043), the mirror keeps its alternate screen. Claude Code (2.1.319, read from its code) arms a start check
 * on every fullscreen launch: a process that dies before 10 s after its first frame counts as a failed start, and two
 * of them for one version turn fullscreen off on the machine until the next update (`fullscreenAutoDisabled` in
 * ~/.claude.json). The board kills young sessions by design — a chat moved to another project right after its start,
 * a session closed at once — so on 07.11 two moves of one chat within 23 s turned it off for every later session: the
 * classic renderer, no mouse, the finger scrolled what ConPTY kept and the redraws pulled it back to the bottom.
 * `CLAUDE_CODE_NO_FLICKER=1` turns fullscreen on before that check and arms none. Not when the person chose: the
 * variable (or CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN) already in the server's environment, or `"tui": "default"` in
 * Claude Code's settings — the project's local, the project's, the user's: the first that names `tui` decides.
 */
export function fullscreenEnv(base: NodeJS.ProcessEnv, cwd: string): Record<string, string> {
  if (base.CLAUDE_CODE_NO_FLICKER !== undefined || base.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN !== undefined) return {};
  const files = [path.join(cwd, '.claude', 'settings.local.json'), path.join(cwd, '.claude', 'settings.json'), path.join(claudeHome(base), 'settings.json')];
  for (const file of files) {
    const tui = tuiOf(file);
    if (tui !== undefined) return tui === 'default' ? {} : { CLAUDE_CODE_NO_FLICKER: '1' };
  }
  return { CLAUDE_CODE_NO_FLICKER: '1' };
}

/** `tui` of a Claude Code settings file; undefined — no file, no such key, or not JSON. */
function tuiOf(file: string): unknown {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return s && typeof s === 'object' ? (s as Record<string, unknown>).tui : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a launch on a profile adds to the session's environment (T-134): a provider's variables and its key command
 * (`app.providers.launchFor`), or the level of a Claude profile (`CLAUDE_CODE_EFFORT_LEVEL` — it wins over the board's
 * «Глубина размышлений»). null — nothing.
 */
export interface ProfileEnv {
  env: Record<string, string>;
  unset: readonly string[];
  /** `apiKeyHelper` of the session's `--settings` */
  keyHelper?: string;
}

/** `--settings` of `args` with the key command of a provider added (T-134); none there — one of its own. */
export function argsWithKeyHelper(args: readonly string[], keyHelper: string): string[] {
  const out = [...args];
  const at = out.indexOf('--settings');
  if (at >= 0 && at + 1 < out.length) out[at + 1] = withKeyHelper(out[at + 1], keyHelper);
  else out.splice(0, 0, '--settings', JSON.stringify({ apiKeyHelper: keyHelper }));
  return out;
}

/**
 * The environment of a session's Claude Code: the server's, cleaned, + the session's + the effort + its subagents on
 * its own model (T-153, `SUBAGENT_ENV`) + the profile's.
 */
export function sessionEnv(
  base: NodeJS.ProcessEnv, own: Record<string, string>, effort: Record<string, string>, prof: ProfileEnv | null,
  network?: string | AgentNetwork,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = scrubEnv(base);
  for (const k of [...SUBAGENT_UNSET, ...(prof?.unset ?? [])]) delete env[k];
  const child = { ...env, ...own, ...effort, ...SUBAGENT_ENV, ...(prof?.env ?? {}), TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  // A QED provider has its own validated launch route (including the local translator for SOCKS).
  return prof?.keyHelper ? child : agentNetworkEnv(child, 'claude', network);
}
