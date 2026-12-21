/**
 * `qed hook agents` — the command of `subagentStatusLine` in the settings of the sessions the board starts (SPEC §«Сессии, обработчики, живое состояние»,
 * api.ts `sessionSettings`). Claude Code runs it 0.3 s after its agents panel gets a row and every 5 s while it has
 * any, the rows as JSON on stdin (`tasks`: one entry per row). The command tells the server how many rows there are
 * (`POST /hook/agents`) and prints nothing: an empty output keeps Claude Code's own rows. It runs every 5 s, so it
 * imports next to nothing; it never fails and never speaks — no server, no stdin, not JSON → exit 0 without a word.
 */
import { ROUTES, type AgentsIngest } from '../shared/api.js';

/** A stdin that never closes is cut off here: Claude Code waits for its command, the panel must not. */
const STDIN_WAIT_MS = 1500;
/** As `qed hook`: the server answers at once or not at all. */
const POST_TIMEOUT_MS = 300;

const NON_AGENT_TASK_RE = /bash|shell|monitor/i;

function isRunningSubagent(t: Record<string, unknown>): boolean {
  if (typeof t.status === 'string' && t.status && t.status !== 'running') return false;
  if (typeof t.type === 'string' && NON_AGENT_TASK_RE.test(t.type)) return false;
  return true;
}

/** The body for the server from Claude Code's JSON and the pty's env; null — nothing to tell. */
export function agentsIngest(stdinText: string, env: NodeJS.ProcessEnv): AgentsIngest | null {
  if (env.QED_HOOK_SKIP === '1') return null; // as `qed hook`: a run QED itself spawned
  let payload: unknown;
  try {
    payload = JSON.parse(stdinText.replace(/^\u{FEFF}/u, ''));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  const sid = typeof p.session_id === 'string' ? p.session_id.trim() : '';
  const own = typeof env.QED_SESSION === 'string' ? env.QED_SESSION.trim() : '';
  if (!sid && !own) return null;
  // a JSON without the list is a format this version does not know: no rows — the terminal stays as it is
  const entries = Array.isArray(p.tasks) ? p.tasks.filter((t): t is Record<string, unknown> => t !== null && typeof t === 'object' && !Array.isArray(t)) : [];
  const rows = entries.length;
  const running = entries.filter(isRunningSubagent).length;
  const out: AgentsIngest = { rows, running };
  if (sid) out.session_id = sid;
  if (own) out.qed_session = own;
  return out;
}

export async function runAgents(stdinText: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const port = Number(env.QED_PORT);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return;
  const body = agentsIngest(stdinText, env);
  if (!body) return;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${ROUTES.agents}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    await res.arrayBuffer().catch(() => undefined);
  } catch {
    /* the server is optional */
  }
}

/** Stdin as text: all of it at its end, what came by `ms` otherwise; '' for a terminal or a read error. */
function readStdin(ms: number): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // an open stdin would keep the process alive past the post: Claude Code waits for the command to exit
      process.stdin.destroy();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, ms);
    process.stdin.on('data', (c: Buffer) => chunks.push(c));
    process.stdin.once('end', finish);
    process.stdin.once('error', finish);
  });
}

export async function agentsCommand(): Promise<void> {
  await runAgents(await readStdin(STDIN_WAIT_MS), process.env);
}
