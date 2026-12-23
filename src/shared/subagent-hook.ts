import fs from 'node:fs';
import path from 'node:path';
import type { HookIngest } from './api.js';
import { SESSION_ID_RE } from './schema.js';
import { writeFileAtomic } from './store.js';

// Unlike top-level chats, child Claude processes have no session file. Keep only the latest
// undelivered turn event, never a prompt, permission body, path from the hook or launch policy.
function file(settings: string, id: string): string | undefined {
  if (!SESSION_ID_RE.test(id)) return;
  return path.join(path.dirname(settings), 'subagents', 'pending', id + '.json');
}

export function saveChildHook(settings: string, id: string, body: HookIngest, at: number): boolean {
  const target = file(settings, id);
  if (!target) return false;
  const { event, state, last_message, background_kinds } = body;
  if (event === 'session-end' || (event === 'notification' && state !== 'needs_input')) return false;
  if (event === 'session-start' && body.payload.source === 'compact') return false;
  const answer = event === 'stop' && typeof body.payload.last_assistant_message === 'string' ? body.payload.last_assistant_message : undefined;
  writeFileAtomic(target, JSON.stringify({ at, event, state, last_message, background_kinds, answer }), { mode: 0o600 });
  return true;
}

export function takeChildHook(settings: string, id: string, cwd: string, since: number): HookIngest | undefined {
  const target = file(settings, id);
  if (!target || !fs.existsSync(target)) return;
  // Claim before reading, so a newer Stop cannot be unlinked by an older reader.
  const claimed = target + '.' + process.pid;
  fs.renameSync(target, claimed);
  try {
    const data = JSON.parse(fs.readFileSync(claimed, 'utf8'));
    if (!data || !Number.isFinite(data.at) || data.at < since) return;
    const { event, state, last_message, answer, background_kinds } = data;
    if (!['session-start', 'user-prompt-submit', 'stop', 'stop-failure', 'notification'].includes(event)) return;
    if (!['running', 'waiting', 'background', 'limit', 'needs_input'].includes(state)) return;
    return {
      event, state, session_id: id, qed_session: id, task: null, cwd,
      payload: { qed_subagent: true, ...(typeof answer === 'string' ? { last_assistant_message: answer } : {}) },
      ...(typeof last_message === 'string' ? { last_message } : {}),
      ...(Array.isArray(background_kinds) && background_kinds.every((k) => typeof k === 'string') ? { background_kinds } : {}),
    };
  } finally {
    fs.rmSync(claimed, { force: true });
  }
}
