/**
 * QED's hooks for a session of a driven agent (T-229 Codex, T-249 Antigravity — `AgentCaps.server_hooks`). The agent
 * runs no `qed hook` of its own here: the server runs it — the same
 * command Claude Code runs (`qed hook <event>`, src/context/hook.ts), with a payload shaped as Claude Code's and the
 * session's own variables (QED_SESSION, QED_TASK, QED_PORT, QED_REPO) — on the events its server tells (Codex's app-server, agy's ACP):
 * session-start (the thread started or taken up), user-prompt-submit (a message of the person), stop (a turn ended),
 * stop-failure (a turn ended on an error), session-end (the pty exited). So the card and the session file, the answers
 * file of `qed done`, the notices of the prompt and the block of a Stop are the very same as Claude Code's; the hook
 * tells the server's `/hook` itself (QED_PORT). What the hook answers Claude Code — the context it adds, a block of the
 * stop — `parseHookOutput` reads, and the session puts it into its conversation (codex/session.ts, agy/session.ts).
 */
import { spawn } from 'node:child_process';
import type { HookEvent } from '../../shared/api.js';
import { selfCommand } from '../../shared/self.js';
import { killChild } from '../proc.js';

/** A hook that waits for the link search holds the person's message up to 60 s (LINK_WAIT_MAX_SEC), as in Claude Code (75 s). */
export const PROMPT_HOOK_TIMEOUT_MS = 75_000;
/** Every other hook: files only, ≤ 1 s, with a margin for a loaded machine. */
export const HOOK_TIMEOUT_MS = 15_000;

/** Claude Code's name of each event: `hook_event_name` of the payload. */
const EVENT_NAME: Record<HookEvent, string> = {
  'session-start': 'SessionStart',
  'user-prompt-submit': 'UserPromptSubmit',
  stop: 'Stop',
  'stop-failure': 'StopFailure',
  notification: 'Notification',
  'session-end': 'SessionEnd',
};

export interface HookOutput {
  /** `hookSpecificOutput.additionalContext`: what Claude Code would add to the conversation */
  context: string;
  /** `{decision: 'block', reason}` of a Stop: the turn is to go on with `reason` */
  block: string | null;
}

/** The stdout of `qed hook` → what it asks; nothing (or not JSON) — no context, no block. */
export function parseHookOutput(stdout: string): HookOutput {
  const out: HookOutput = { context: '', block: null };
  const text = stdout.trim();
  if (!text) return out;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return out;
  }
  if (!v || typeof v !== 'object') return out;
  const o = v as { decision?: unknown; reason?: unknown; hookSpecificOutput?: unknown };
  if (o.decision === 'block' && typeof o.reason === 'string' && o.reason.trim()) out.block = o.reason;
  const h = o.hookSpecificOutput;
  if (h && typeof h === 'object') {
    const c = (h as { additionalContext?: unknown }).additionalContext;
    if (typeof c === 'string') out.context = c;
  }
  return out;
}

/** The payload of `event` as Claude Code would send it, for the session `sessionId` in `cwd`. */
export function hookPayload(event: HookEvent, sessionId: string, cwd: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { session_id: sessionId, cwd, hook_event_name: EVENT_NAME[event], ...extra };
}

export type HookRun = (event: HookEvent, payload: Record<string, unknown>, env: NodeJS.ProcessEnv, cwd: string) => Promise<HookOutput>;

/**
 * Runs `qed hook <event>` with `payload` on stdin; never rejects: a hook that fails or does not answer in time adds
 * nothing (as in Claude Code: a broken hook does not stop the session), a line goes to `log` — named by `who` (the
 * agent's name, `AGENT_LABEL`).
 */
export function runQedHook(log: (line: string) => void, who = 'Codex'): HookRun {
  return (event, payload, env, cwd) =>
    new Promise<HookOutput>((resolve) => {
      const [cmd, ...pre] = selfCommand();
      let stdout = '';
      let stderr = '';
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(parseHookOutput(stdout));
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(cmd, [...pre, 'hook', event], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        log(`${who}: обработчик ${event} не запустился: ${(e as Error).message}`);
        resolve({ context: '', block: null });
        return;
      }
      const timer = setTimeout(
        () => {
          log(`${who}: обработчик ${event} не ответил вовремя — пропущен`);
          killChild(child);
          finish();
        },
        event === 'user-prompt-submit' ? PROMPT_HOOK_TIMEOUT_MS : HOOK_TIMEOUT_MS,
      );
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (d: string) => {
        stdout += d;
      });
      child.stderr?.on('data', (d: string) => {
        if (stderr.length < 4000) stderr += d;
      });
      child.on('error', (e) => {
        log(`${who}: обработчик ${event}: ${e.message}`);
        finish();
      });
      child.on('close', (code) => {
        if (code !== 0 && stderr.trim()) log(`${who}: обработчик ${event} вышел с кодом ${code}: ${stderr.trim().split(/\r?\n/)[0]}`);
        finish();
      });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(JSON.stringify(payload));
    });
}
