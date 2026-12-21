/**
 * Where Claude Code keeps the journal of a session (T-053) — the rules live in `src/shared/journal.ts` (since T-176
 * `qed chat-notes` reads the journals too); the server takes them from here as before.
 */
import path from 'node:path';

export { PROJECT_KEY_MAX, journalFile, projectKey, stringHash } from '../../shared/journal.js';

/** Two paths name one file: resolved, and on Windows without regard to case. */
export function samePath(a: string, b: string): boolean {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}
