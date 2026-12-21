/**
 * Where Antigravity (`agy`) keeps the data of the board's main sessions (T-249): a profile of its own under QED's
 * folder, `<QED_HOME>/agy-main`. A live session (`agy acp`) gets `--gemini-dir <agyMainHome>/.gemini --app-data-dir
 * antigravity-cli`; a print run (`agy -p` — it knows no such flags, checked on agy 1.5.14) gets HOME and USERPROFILE =
 * `agyMainHome()` and so finds the same `<HOME>/.gemini/antigravity-cli`: the background work goes on with the
 * conversations of the main sessions. HOME and USERPROFILE of the main session itself stay the person's own — the
 * agent's commands (git, ssh, npm) see the real profile; only agy's own data moves. The second opinion's profile
 * (`~/.qed/agy-profile`, src/server/helpers/agy.ts) is another one — they are never mixed.
 *
 * The layout (agy 1.5.14, `agy acp --gemini-dir G --app-data-dir antigravity-cli` writes `G/antigravity-cli` and
 * `G/config`): `antigravity-cli/conversations/<id>.db` (SQLite of the steps),
 * `antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl` (the conversation line by line), `config/` (the
 * skills, `mcp_config.json`).
 */
import path from 'node:path';
import { qedHome } from './settings.js';

/** agy's `--app-data-dir` of the main sessions: the folder of its data under the `.gemini` folder (agy's default name). */
export const AGY_APP_DATA_DIR = 'antigravity-cli';

/** An id of agy's conversation (= the ACP `sessionId`): a UUID; anything else is never turned into a path. */
const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAgyConversationId(v: unknown): v is string {
  return typeof v === 'string' && CONVERSATION_ID_RE.test(v);
}

/** `<QED_HOME>/agy-main`: the HOME / USERPROFILE of agy's print runs (`agy -p`) on the main sessions' profile. */
export function agyMainHome(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'agy-main');
}

/** `<agyMainHome>/.gemini`: `--gemini-dir` of the main sessions' `agy acp`. */
export function agyMainGeminiDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(agyMainHome(env), '.gemini');
}

/** agy's data folder of the main sessions: `<agyMainGeminiDir>/antigravity-cli` (conversations, brain, presence locks). */
export function agyMainData(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(agyMainGeminiDir(env), AGY_APP_DATA_DIR);
}

/** agy's config folder of the main sessions: `<agyMainGeminiDir>/config` — the skills (`skills/`) and `mcp_config.json` it takes. */
export function agyMainConfig(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(agyMainGeminiDir(env), 'config');
}

/** The SQLite file of conversation `id` (`conversations/<id>.db`); null — not an id of agy's. */
export function agyConversationDb(id: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return isAgyConversationId(id) ? path.join(agyMainData(env), 'conversations', `${id}.db`) : null;
}

/** The transcript of conversation `id` (`brain/<id>/.system_generated/logs/transcript.jsonl`); null — not an id of agy's. */
export function agyTranscript(id: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return isAgyConversationId(id) ? path.join(agyMainData(env), 'brain', id, '.system_generated', 'logs', 'transcript.jsonl') : null;
}

/** Safe directory name for a child subagent session id (UUIDs in production, short safe ids in tests). */
const SUBAGENT_DIR_RE = /^[A-Za-z0-9_-]{1,80}$/;

/** `<QED_HOME>/agy-sub`: root folder holding per-subagent isolated Antigravity profiles (T-275). */
export function agySubagentsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'agy-sub');
}

/** `<QED_HOME>/agy-sub/<sessionId>`: isolated HOME / USERPROFILE of a child Antigravity subagent (T-275). */
export function agySubagentHome(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!SUBAGENT_DIR_RE.test(sessionId)) throw new Error(`неверный номер сессии Antigravity: ${sessionId}`);
  return path.join(agySubagentsDir(env), sessionId);
}

/** `<agySubagentHome>/.gemini`: `--gemini-dir` of a child Antigravity subagent (T-275). */
export function agySubagentGeminiDir(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(agySubagentHome(sessionId, env), '.gemini');
}

/** `<agySubagentGeminiDir>/antigravity-cli`: data folder of a child Antigravity subagent (T-275). */
export function agySubagentData(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(agySubagentGeminiDir(sessionId, env), AGY_APP_DATA_DIR);
}
