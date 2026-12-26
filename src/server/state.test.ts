import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HookIngest, SessionInfo } from '../shared/api.js';
import { commit, git, gitOk } from '../shared/git.js';
import { initCachedTestRepo } from '../../test/helpers/repo.js';
import { LIMITS, nowIso, type DecisionRecord, type SessionFile } from '../shared/schema.js';
import { listRecords, listTasks, parseRecordText, readTask, taskPath, writeTask } from '../shared/store.js';
import { extractTaskId } from './app.js';
import { GitHeadCache, type HeadInfo } from './gitcache.js';
import { buildGraph, liveStateFor } from './graph.js';
import { parseHookIngest } from './hooks.js';
import { originAllowed } from './origin.js';
import { pickerScript, powershellArgs, powershellPicker } from './picker.js';
import { spawnErrorText } from './pty.js';
import { StaleService, recordSummary, toSummary } from './records.js';
import { ENDED_KEEP, END_REASON_RESTART, END_REASON_SHUTDOWN, SessionRegistry, askText, cwdIsWorktree, deriveHookState, fileToInfo, infoToFile, loadRecord, loadRecords, loadTask, loadTasks, sessionFileOver } from './state.js';
import { validate } from './ws.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIX_REPO = path.resolve(here, '../../fixtures/repo');
const WIN = process.platform === 'win32';

const hook = (p: Partial<HookIngest> & { event: HookIngest['event'] }): HookIngest => ({
  session_id: 'aaaaaaaa-0000-4000-8000-000000000001',
  task: null,
  cwd: 'C:\\repo',
  payload: {},
  ...p,
});

function owned(reg: SessionRegistry, id = 'bbbbbbbb-0000-4000-8000-000000000002'): SessionInfo {
  const now = nowIso();
  return reg.register({ session_id: id, task: 'T-002', state: 'starting', started: now, updated: now, cwd: 'C:\\repo', cols: 120, rows: 30, worktree: false, pid: 1 });
}

describe('SessionRegistry', () => {
  it('creates a session from a hook of an unknown (manual) session and keeps task across hooks', () => {
    const reg = new SessionRegistry();
    const s = reg.applyHook(hook({ event: 'user-prompt-submit', task: 'T-002' }))!;
    expect(s.state).toBe('running');
    expect(s.cols).toBe(0);
    expect(s.worktree).toBe(false);
    expect(reg.isOwned(s.session_id)).toBe(false);
    const s2 = reg.applyHook(hook({ event: 'stop', task: null, payload: { last_assistant_message: 'x'.repeat(500) } }))!;
    expect(s2.task).toBe('T-002');
    expect(s2.state).toBe('waiting');
    expect(s2.last_message).toHaveLength(300);
    expect(reg.applyHook(hook({ event: 'notification', payload: { notification_type: 'permission_prompt' } }))!.state).toBe('needs_input');
    expect(reg.applyHook(hook({ event: 'notification', payload: { notification_type: 'auth_success' } }))!.state).toBe('needs_input');
    expect(reg.applyHook(hook({ event: 'notification', payload: { notification_type: 'idle_prompt' } }))!.state).toBe('waiting');
    const end = reg.applyHook(hook({ event: 'session-end', payload: { reason: 'prompt_input_exit' } }))!;
    expect(end.state).toBe('ended');
    expect(end.end_reason).toBe('prompt_input_exit');
    expect(end.ended).toBeTruthy();
  });

  it('chats without a project (T-200): on every project’s list, never another project’s; moved — the root, cwd and mark follow', () => {
    const reg = new SessionRegistry();
    reg.setLoose('C:\\home\\.qed\\chats');
    reg.setRoot('C:\\a');
    const now = nowIso();
    const chat = (id: string, cwd: string): SessionInfo => ({ session_id: id, task: null, chat: true, state: 'waiting', started: now, updated: now, cwd, cols: 120, rows: 30, worktree: false });
    const loose = reg.register(chat('cccccccc-0000-4000-8000-000000000003', 'C:\\home\\.qed\\chats'), 'C:\\home\\.qed\\chats');
    const own = reg.register(chat('dddddddd-0000-4000-8000-000000000004', 'C:\\b'), 'C:\\b');
    expect(loose.loose).toBe(true);
    expect(own.loose).toBeUndefined();
    expect(reg.belongs(loose.session_id)).toBe(true);
    expect(reg.list().map((s) => s.session_id)).toEqual([loose.session_id]);
    expect(reg.away().map((a) => a.info.session_id)).toEqual([own.session_id]);
    // another project open: the chat without a project is there too
    reg.setRoot('C:\\b');
    expect(reg.list().map((s) => s.session_id).sort()).toEqual([loose.session_id, own.session_id].sort());
    expect(reg.away()).toEqual([]);
    expect(reg.isLooseSession(loose.session_id)).toBe(true);
    // into a project and out of every one
    expect(reg.moveTo(loose.session_id, 'C:\\a')).toBe(true);
    expect(loose).toMatchObject({ cwd: path.resolve('C:\\a') });
    expect(loose.loose).toBeUndefined();
    expect(reg.belongs(loose.session_id)).toBe(false);
    expect(reg.away().map((a) => a.info.session_id)).toEqual([loose.session_id]);
    expect(reg.moveTo(own.session_id, 'C:\\home\\.qed\\chats')).toBe(true);
    expect(own.loose).toBe(true);
    expect(reg.moveTo('eeeeeeee-0000-4000-8000-000000000005', 'C:\\a')).toBe(false);
  });

  it('explicit state from `qed hook` wins over derivation', () => {
    const reg = new SessionRegistry();
    expect(reg.applyHook(hook({ event: 'session-start', state: 'running' }))!.state).toBe('running');
  });

  it('T-119: a compaction keeps the server’s state whatever the hook sends — an Esc no hook told stays told', () => {
    const reg = new SessionRegistry();
    const s = owned(reg);
    const compact = (state?: SessionInfo['state']) => reg.applyHook(hook({ event: 'session-start', session_id: s.session_id, payload: { source: 'compact' }, ...(state ? { state } : {}) }))!.state;
    reg.applyHook(hook({ event: 'user-prompt-submit', session_id: s.session_id, state: 'running' }));
    expect(compact('running')).toBe('running');
    // the chat's Esc: the server made it waiting, the hook's file still says running
    s.state = 'waiting';
    expect(compact('running')).toBe('waiting');
    s.state = 'background';
    expect(compact('running')).toBe('background');
    expect(compact()).toBe('background');
    // a session the server meets first by its compaction: the hook's word
    expect(reg.applyHook(hook({ event: 'session-start', session_id: 'eeee0000-0000-4000-8000-000000000005', payload: { source: 'compact' }, state: 'running' }))!.state).toBe('running');
    expect(deriveHookState('session-start', 'background', { source: 'compact' })).toBeUndefined();
    expect(deriveHookState('session-start', 'waiting', { source: 'clear' })).toBe('waiting');
  });

  it('derives states per SPEC §«Сессии, обработчики, живое состояние»', () => {
    expect(deriveHookState('session-start', undefined, {})).toBe('waiting');
    expect(deriveHookState('session-start', 'running', {})).toBe('running');
    expect(deriveHookState('user-prompt-submit', 'waiting', {})).toBe('running');
    expect(deriveHookState('stop', 'running', {})).toBe('waiting');
    expect(deriveHookState('notification', 'running', { notification_type: 'agent_needs_input' })).toBe('needs_input');
    expect(deriveHookState('notification', 'running', { notification_type: 'auth_success' })).toBeUndefined();
    expect(deriveHookState('session-end', 'running', {})).toBe('ended');
    // T-100: a turn cut by an API error — the limit stops Claude, any other error waits for the user
    expect(deriveHookState('stop-failure', 'running', { error: 'rate_limit' })).toBe('limit');
    expect(deriveHookState('stop-failure', 'running', { error: 'overloaded' })).toBe('waiting');
    expect(deriveHookState('notification', 'limit', { notification_type: 'idle_prompt' })).toBeUndefined();
    expect(deriveHookState('notification', 'limit', { notification_type: 'permission_prompt' })).toBe('needs_input');
  });

  it('T-100: a StopFailure on the limit — «кончился лимит» with the error in Russian, the open question kept; the session stays live', () => {
    expect(parseHookIngest({ event: 'stop-failure', session_id: 'a1', state: 'limit' })).toMatchObject({ ok: true, value: { event: 'stop-failure', state: 'limit' } });
    const reg = new SessionRegistry();
    reg.applyHook(hook({ event: 'stop', task: 'T-002', payload: { last_assistant_message: 'Какой TTL ставим?\n\nТебе: 30 или 60 с?' } }));
    reg.applyHook(hook({ event: 'user-prompt-submit', payload: { prompt: '<task-notification>…</task-notification>' } }));
    // a body without the hook's own text (state derived, message from the payload)
    const s = reg.applyHook(hook({ event: 'stop-failure', payload: { error: 'rate_limit', last_assistant_message: "You've hit your weekly limit · resets Nov 1, 12am (Europe/London)" } }))!;
    expect(s.state).toBe('limit');
    expect(s.last_message).toBe('Claude Code: кончился недельный лимит, сброс — 1 ноя, 00:00');
    expect(s.last_ask).toBe('Тебе: 30 или 60 с?');
    expect(reg.live().map((x) => x.session_id)).toEqual([s.session_id]);
    expect(reg.liveFor('T-002')?.session_id).toBe(s.session_id);
    expect(reg.applyHook(hook({ event: 'notification', payload: { notification_type: 'idle_prompt' } }))!.state).toBe('limit');
    // the file keeps it across a server restart while the `claude` lives
    expect(fileToInfo(infoToFile(s)).state).toBe('limit');
    expect(reg.applyHook(hook({ event: 'user-prompt-submit', payload: { prompt: 'продолжай' } }))!.state).toBe('running');
  });

  it('T-077: what a session in background waits for — from the hook, kept by the idle notice and the file; gone in other states', () => {
    expect(parseHookIngest({ event: 'stop', session_id: 'a1', state: 'background', background_kinds: ['shell', 7, '', 'x'.repeat(65)] })).toMatchObject({
      ok: true,
      value: { background_kinds: ['shell'] },
    });
    expect(parseHookIngest({ event: 'stop', session_id: 'a1', background_kinds: 'shell' })).toMatchObject({ ok: true, value: {} });
    const reg = new SessionRegistry();
    const s = reg.applyHook(hook({ event: 'stop', state: 'background', background_kinds: ['shell'], payload: {} }))!;
    expect(s.background_kinds).toEqual(['shell']);
    // a `qed hook` before T-077 sends none: the kinds known stay
    expect(reg.applyHook(hook({ event: 'notification', state: 'background', payload: { notification_type: 'idle_prompt' } }))!.background_kinds).toEqual(['shell']);
    expect(infoToFile(s).background_kinds).toEqual(['shell']);
    expect(sessionFileOver(s, null).background_kinds).toEqual(['shell']);
    expect(reg.applyHook(hook({ event: 'user-prompt-submit', state: 'running', payload: { prompt: '<task-notification>…</task-notification>' } }))!.background_kinds).toBeUndefined();
    expect(infoToFile(s).background_kinds).toBeUndefined();
    const f: SessionFile = { session_id: 'eeeeeeee-0000-4000-8000-00000000000b', task: 'T-001', state: 'background', started: nowIso(), updated: nowIso(), cwd: 'C:\\repo', background_kinds: ['subagent', 7 as unknown as string] };
    expect(fileToInfo(f).background_kinds).toEqual(['subagent']);
    expect(fileToInfo({ ...f, state: 'waiting' }).background_kinds).toBeUndefined();
  });

  it('a Stop with background work still running → background, kept by the idle notice (SPEC §«Сессии, обработчики, живое состояние»)', () => {
    const subagent = { id: 'a1', type: 'subagent', status: 'running', description: 'Где считается TTL', agent_type: 'Explore' };
    expect(deriveHookState('stop', 'running', { background_tasks: [subagent], last_assistant_message: 'Жду субагентов.' })).toBe('background');
    // T-209: a question asked while the work runs does not call yet
    expect(deriveHookState('stop', 'running', { background_tasks: [subagent], last_assistant_message: 'Тебе: какой TTL ставим?' })).toBe('background');
    expect(deriveHookState('stop', 'running', { background_tasks: [] })).toBe('waiting');
    expect(deriveHookState('notification', 'background', { notification_type: 'idle_prompt' })).toBeUndefined();
    expect(deriveHookState('notification', 'background', { notification_type: 'permission_prompt' })).toBe('needs_input');

    // a POST without a state (`qed hook` always sends one): the server derives the same
    const reg = new SessionRegistry();
    const s = reg.applyHook(hook({ event: 'stop', task: 'T-002', payload: { background_tasks: [subagent], last_assistant_message: 'Жду субагентов.' } }))!;
    expect(s.state).toBe('background');
    expect(s.background_kinds).toEqual(['subagent']);
    expect(s.last_ask).toBeUndefined();
    expect(reg.live().map((x) => x.session_id)).toEqual([s.session_id]);
    expect(reg.liveFor('T-002')?.session_id).toBe(s.session_id);
    expect(reg.applyHook(hook({ event: 'notification', payload: { notification_type: 'idle_prompt' } }))!.state).toBe('background');
    expect(reg.applyHook(hook({ event: 'user-prompt-submit', payload: { prompt: '<task-notification>…</task-notification>' } }))!.state).toBe('running');
    expect(reg.applyHook(hook({ event: 'stop', payload: { background_tasks: [], last_assistant_message: 'Тебе: какой TTL ставим?' } }))!).toMatchObject({ state: 'waiting', last_ask: 'Тебе: какой TTL ставим?' });
    // T-132: the offer to close the task while an agent runs is no question — the server derives the wait too
    const CLOSE = 'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».';
    const offered = reg.applyHook(hook({ event: 'stop', payload: { background_tasks: [subagent], last_assistant_message: `Жду субагента.\n\n${CLOSE}` } }))!;
    expect(offered.state).toBe('background');
    expect(offered.last_ask).toBeUndefined();
    expect(reg.applyHook(hook({ event: 'stop', payload: { background_tasks: [], last_assistant_message: CLOSE } }))!).toMatchObject({ state: 'waiting', last_ask: CLOSE });
    // T-209: a real question while an agent runs — the wait for the agent, the question kept for the card
    expect(reg.applyHook(hook({ event: 'stop', payload: { background_tasks: [subagent], last_assistant_message: 'Жду субагента.\n\nТебе: какой TTL ставим?' } }))!).toMatchObject({
      state: 'background',
      background_kinds: ['subagent'],
      last_ask: 'Тебе: какой TTL ставим?',
    });

    // `qed hook` sends it explicitly; at a server restart a session file with a living pid stays live, a dead one ends
    const fresh = reg.applyHook(hook({ event: 'stop', session_id: 'cccccccc-0000-4000-8000-000000000009', state: 'background', payload: {} }))!;
    expect(fresh.state).toBe('background');
    const file: SessionFile = { session_id: 'dddddddd-0000-4000-8000-00000000000a', task: 'T-001', state: 'background', started: nowIso(), updated: nowIso(), cwd: 'C:\\repo', pid: process.pid };
    expect(new SessionRegistry().applyFile(file, null, { restart: true })!.state).toBe('background');
    expect(new SessionRegistry().applyFile({ ...file, pid: 999_999_999 }, null, { restart: true })).toMatchObject({ state: 'ended', end_reason: END_REASON_RESTART });
  });

  it('a report from background work is no answer: the open question stays (SPEC §«Сессии, обработчики, живое состояние»)', () => {
    const reg = new SessionRegistry();
    const ask = 'Тебе: какой TTL ставим?';
    reg.applyHook(hook({ event: 'stop', state: 'waiting', last_ask: ask, payload: { last_assistant_message: ask } }));
    // `qed hook` keeps the question on a `<task-notification>` turn and says so
    const r = reg.applyHook(hook({ event: 'user-prompt-submit', state: 'running', last_ask: ask, payload: { prompt: '<task-notification>\n<task-id>a1</task-id>' } }))!;
    expect(r).toMatchObject({ state: 'running', last_ask: ask });
    // a prompt the user typed answers it, whatever the hook sent
    expect(reg.applyHook(hook({ event: 'user-prompt-submit', state: 'running', last_ask: ask, payload: { prompt: '60 с' } }))!).not.toHaveProperty('last_ask');
  });

  it('a newer `qed hook` with a state this server does not know: the event still counts, the session stays live', () => {
    const parsed = parseHookIngest({ event: 'stop', session_id: 'abc', state: 'thinking-hard', payload: { last_assistant_message: 'Жду.' } });
    expect(parsed.ok).toBe(true);
    expect('state' in (parsed as { ok: true; value: HookIngest }).value).toBe(false);
    const file = { session_id: 'eeeeeeee-0000-4000-8000-00000000000b', task: 'T-001', state: 'thinking-hard' as unknown as SessionFile['state'], started: nowIso(), updated: nowIso(), cwd: 'C:\\repo', pid: process.pid };
    expect(fileToInfo(file).state).toBe('running');
    expect(new SessionRegistry().applyFile({ ...file, pid: 999_999_999 }, null, { restart: true })!.state).toBe('ended');
  });

  it('pty exit is final: later hooks cannot resurrect an owned session', () => {
    const reg = new SessionRegistry();
    const s = owned(reg);
    reg.applyHook(hook({ event: 'user-prompt-submit', session_id: s.session_id }));
    expect(s.state).toBe('running');
    reg.markExit(s.session_id, 1);
    expect(s.state).toBe('crashed');
    expect(s.end_reason).toBe('exit 1');
    const after = reg.applyHook(hook({ event: 'user-prompt-submit', session_id: s.session_id, last_message: 'late' }))!;
    expect(after.state).toBe('crashed');
    expect(after.last_message).toBe('late');
    expect(reg.markExit('nope', 0)).toBeNull();
  });

  it('killed exit is `ended` regardless of the exit code', () => {
    const reg = new SessionRegistry();
    const s = owned(reg);
    reg.markExit(s.session_id, -1073741510, { killed: true });
    expect(s.state).toBe('ended');
    expect(s.end_reason).toBe('killed');
  });

  it('B8: /clear and /resume on an owned pty keep it live (waiting); only a real end or the pty exit ends it', () => {
    const reg = new SessionRegistry();
    const s = owned(reg);
    reg.applyHook(hook({ event: 'user-prompt-submit', session_id: s.session_id }));
    // `qed hook session-end` always sends state: 'ended' explicitly
    const cleared = reg.applyHook(hook({ event: 'session-end', session_id: s.session_id, state: 'ended', payload: { reason: 'clear' } }))!;
    expect(cleared.state).toBe('waiting');
    expect(cleared.ended).toBeUndefined();
    expect(cleared.end_reason).toBeUndefined();
    expect(reg.applyHook(hook({ event: 'session-end', session_id: s.session_id, state: 'ended', payload: { reason: 'resume' } }))!.state).toBe('waiting');
    // the session file the hook wrote says ended/clear as well (watcher path)
    const file = { session_id: s.session_id, task: 'T-002', state: 'ended' as const, started: s.started, updated: '2999-01-01T00:00:00+00:00', cwd: 'C:\\repo', ended: '2999-01-01T00:00:00+00:00', end_reason: 'clear' };
    expect(reg.applyFile(file)!.state).toBe('waiting');
    expect(s.end_reason).toBeUndefined();
    expect(reg.liveFor('T-002')!.session_id).toBe(s.session_id);
    // a hook-only session: /clear ends that session id (the next one arrives under a new id)
    reg.applyHook(hook({ event: 'user-prompt-submit', task: 'T-003' }));
    expect(reg.applyHook(hook({ event: 'session-end', state: 'ended', payload: { reason: 'clear' } }))!.state).toBe('ended');
    // a real exit reason ends the owned session too (the pty exit follows and keeps this reason)
    reg.applyHook(hook({ event: 'session-end', session_id: s.session_id, state: 'ended', payload: { reason: 'prompt_input_exit' } }));
    expect(s.state).toBe('ended');
    expect(s.end_reason).toBe('prompt_input_exit');
  });

  it('B8: a resumed hook-only session (session-start after end) loses ended/end_reason', () => {
    const reg = new SessionRegistry();
    reg.applyHook(hook({ event: 'user-prompt-submit', task: 'T-002' }));
    reg.applyHook(hook({ event: 'session-end', state: 'ended', payload: { reason: 'prompt_input_exit' } }));
    const s = reg.applyHook(hook({ event: 'session-start', state: 'running', payload: { source: 'resume' } }))!;
    expect(s.state).toBe('running');
    expect(s.ended).toBeUndefined();
    expect(s.end_reason).toBeUndefined();
  });

  it('R11: the first end_reason wins; crashed is never downgraded by DELETE or a late exit', () => {
    const reg = new SessionRegistry();
    const a = owned(reg, 'aaaa1111-0000-4000-8000-000000000001');
    reg.applyHook(hook({ event: 'session-end', session_id: a.session_id, state: 'ended', payload: { reason: 'prompt_input_exit' } }));
    reg.markExit(a.session_id, 0);
    expect(a).toMatchObject({ state: 'ended', end_reason: 'prompt_input_exit', exit_code: 0 });
    const b = owned(reg, 'bbbb1111-0000-4000-8000-000000000002');
    reg.markExit(b.session_id, 1);
    expect(reg.markExit(b.session_id, 0, { killed: true })).toBeNull(); // DELETE after a crash
    expect(b).toMatchObject({ state: 'crashed', end_reason: 'exit 1', exit_code: 1 });
    const c = owned(reg, 'cccc1111-0000-4000-8000-000000000003');
    reg.markExit(c.session_id, 0, { killed: true, reason: END_REASON_SHUTDOWN });
    expect(reg.markExit(c.session_id, -1073741510, { killed: true })).toBeNull(); // the real exit after the kill
    expect(c).toMatchObject({ state: 'ended', end_reason: 'server shutdown' });
    const d = owned(reg, 'dddd1111-0000-4000-8000-000000000004');
    reg.applyHook(hook({ event: 'session-end', session_id: d.session_id, state: 'ended', payload: { reason: 'other' } }));
    reg.markExit(d.session_id, 3);
    expect(d).toMatchObject({ state: 'crashed', end_reason: 'other (exit 3)' });
  });

  it('an end QED brings itself (endAs): its reason whatever SessionEnd, the file or the exit say, never a crash; a turn takes it back', () => {
    const reg = new SessionRegistry();
    const waiting = (id: string) => {
      const s = owned(reg, id);
      reg.applyHook(hook({ event: 'stop', session_id: id, state: 'waiting' }));
      return s;
    };
    // SessionEnd of the /exit (under the id Claude Code took after /clear), its file, a repeat, then an exit code of a crash
    const a = waiting('aaaa2222-0000-4000-8000-000000000001');
    reg.alias('aaaa2222-0000-4000-8000-0000000000a1', a.session_id);
    expect(reg.endAs(a.session_id, 'task closed')).toBe(true);
    reg.applyHook(hook({ event: 'session-end', session_id: 'aaaa2222-0000-4000-8000-0000000000a1', state: 'ended', payload: { reason: 'prompt_input_exit' } }));
    expect(a).toMatchObject({ state: 'ended', end_reason: 'task closed' });
    const file = { session_id: a.session_id, task: 'T-002', state: 'ended' as const, started: a.started, updated: '2999-01-01T00:00:00+00:00', cwd: 'C:\\repo', ended: '2999-01-01T00:00:00+00:00', end_reason: 'prompt_input_exit' };
    expect(reg.applyFile(file)!.end_reason).toBe('task closed');
    reg.applyHook(hook({ event: 'session-end', session_id: a.session_id, state: 'ended', payload: { reason: 'prompt_input_exit' } }));
    reg.markExit(a.session_id, 1);
    expect(a).toMatchObject({ state: 'ended', end_reason: 'task closed', exit_code: 1 });

    // no hook came: the exit alone
    const b = waiting('bbbb2222-0000-4000-8000-000000000002');
    reg.endAs(b.session_id, 'task closed');
    reg.markExit(b.session_id, 0);
    expect(b).toMatchObject({ state: 'ended', end_reason: 'task closed' });

    // the /exit did not take: a turn ran, so the next end is its own — and an exit code of a crash is a crash again
    const c = waiting('cccc2222-0000-4000-8000-000000000003');
    reg.endAs(c.session_id, 'task closed');
    reg.applyHook(hook({ event: 'user-prompt-submit', session_id: c.session_id, state: 'running' }));
    reg.applyHook(hook({ event: 'stop', session_id: c.session_id, state: 'waiting' }));
    reg.markExit(c.session_id, 1);
    expect(c).toMatchObject({ state: 'crashed', end_reason: 'exit 1' });

    // taken back (the write failed); planned for an exited, a hook-only or a removed session — nothing
    const d = waiting('dddd2222-0000-4000-8000-000000000004');
    reg.endAs(d.session_id, 'task closed');
    reg.keepRunning(d.session_id);
    reg.markExit(d.session_id, 0);
    expect(d.end_reason).toBe('exit');
    expect(reg.endAs(d.session_id, 'task closed')).toBe(false);
    const manual = reg.applyHook(hook({ event: 'stop', task: 'T-003', state: 'waiting' }))!;
    expect(reg.endAs(manual.session_id, 'task closed')).toBe(false);
    const e = waiting('eeee2222-0000-4000-8000-000000000005');
    reg.endAs(e.session_id, 'task closed');
    reg.remove(e.session_id);
    // a removed session forgets the plan: the id registered again ends as usual
    const again = reg.register({ ...e, state: 'running' });
    reg.markExit(again.session_id, 0);
    expect(again.end_reason).toBe('exit');
  });

  it('session files apply only when strictly newer; startup marks dead live sessions ended', () => {
    const reg = new SessionRegistry();
    const s = owned(reg);
    const older = { session_id: s.session_id, task: 'T-002', state: 'running' as const, started: s.started, updated: '2000-01-01T00:00:00+00:00', cwd: 'C:\\repo' };
    expect(reg.applyFile(older)).toBeNull();
    const newer = { ...older, updated: '2999-01-01T00:00:00+00:00', last_message: 'from file' };
    expect(reg.applyFile(newer)!.state).toBe('running');
    expect(s.last_message).toBe('from file');
    // startup scan
    const dead = { session_id: 'cccccccc-0000-4000-8000-000000000003', task: 'T-001', state: 'running' as const, started: nowIso(), updated: nowIso(), cwd: 'C:\\repo\\.qed\\wt\\T-001', pid: 999_999_999 };
    const d = reg.applyFile(dead, null, { restart: true })!;
    expect(d.state).toBe('ended');
    expect(d.end_reason).toBe('server restart');
    expect(d.worktree).toBe(true);
    // R3: an alive pid counts only when it looks like a session process (this test runner is node)
    const alive = { ...dead, session_id: 'dddddddd-0000-4000-8000-000000000004', pid: process.pid };
    expect(reg.applyFile(alive, null, { restart: true })!.state).toBe('running');
    const noPid = { ...dead, session_id: 'eeeeeeee-0000-4000-8000-000000000005', pid: undefined };
    expect(reg.applyFile(noPid, null, { restart: true })!.state).toBe('ended');
  });

  it('removed sessions are tombstoned: late dead files/hooks ignored, live hooks re-add', () => {
    const reg = new SessionRegistry();
    const s = owned(reg);
    expect(reg.remove(s.session_id)).toBe(true);
    expect(reg.applyFile({ session_id: s.session_id, task: 'T-002', state: 'ended', started: s.started, updated: nowIso(), cwd: 'C:\\repo' })).toBeNull();
    expect(reg.applyHook(hook({ event: 'session-end', session_id: s.session_id }))).toBeNull();
    expect(reg.applyHook(hook({ event: 'user-prompt-submit', session_id: s.session_id }))).not.toBeNull();
    expect(reg.has(s.session_id)).toBe(true);
  });

  it('T-297: removed child subagents are permanently tombstoned against late live hooks/files until explicitly registered again', () => {
    const reg = new SessionRegistry();
    const parent = owned(reg, 'aaaa3333-0000-4000-8000-000000000001');
    const childId = 'bbbb3333-0000-4000-8000-000000000002';
    const childAlias = 'cccc3333-0000-4000-8000-000000000003';
    const child: SessionInfo = {
      session_id: childId,
      task: null,
      state: 'running',
      started: nowIso(),
      updated: nowIso(),
      cwd: 'C:\\repo',
      cols: 120,
      rows: 30,
      worktree: false,
      parent_session: parent.session_id,
      subagent_depth: 1,
    };
    reg.register(child);
    expect(reg.alias(childAlias, childId)).toBe(true);
    expect(reg.remove(childId)).toBe(true);
    // Late live hooks/files for the removed child or its alias must NOT resurrect it as an orphan top-level session
    expect(reg.applyHook(hook({ event: 'stop', session_id: childId, task: null, state: 'waiting' }))).toBeNull();
    expect(reg.applyHook(hook({ event: 'notification', session_id: childAlias, task: null, state: 'needs_input' }))).toBeNull();
    expect(reg.applyFile({ session_id: childId, task: null, state: 'waiting', started: child.started, updated: nowIso(), cwd: 'C:\\repo' })).toBeNull();
    expect(reg.has(childId)).toBe(false);
    expect(reg.has(childAlias)).toBe(false);
    // Explicit register (live resume) clears the tombstone
    reg.register({ ...child, state: 'starting' });
    expect(reg.get(childId)?.parent_session).toBe(parent.session_id);
  });

  it('liveFor prefers pty-owned sessions; list is newest first', () => {
    const reg = new SessionRegistry();
    reg.applyHook(hook({ event: 'user-prompt-submit', task: 'T-002', session_id: 'ffffffff-0000-4000-8000-000000000006' }));
    const s = owned(reg);
    expect(reg.liveFor('T-002')!.session_id).toBe(s.session_id);
    expect(reg.liveFor('T-003')).toBeUndefined();
    expect(reg.list().length).toBe(2);
    reg.dropUnowned();
    expect(reg.list().map((x) => x.session_id)).toEqual([s.session_id]);
  });

  it('B2: sessions are filed per repo root; list/liveFor/belongs see the current root only', () => {
    const reg = new SessionRegistry();
    const repoA = WIN ? 'C:\\repoA' : '/repoA';
    const repoB = WIN ? 'C:\\repoB' : '/repoB';
    reg.setRoot(repoA);
    const a = owned(reg, 'aaaa2222-0000-4000-8000-000000000001');
    reg.applyHook(hook({ event: 'user-prompt-submit', task: 'T-002', session_id: 'hook-a' }));
    expect(reg.list()).toHaveLength(2);
    reg.setRoot(repoB);
    expect(reg.list()).toEqual([]);
    expect(reg.liveFor('T-002')).toBeUndefined();
    expect(reg.belongs(a.session_id)).toBe(false);
    expect(reg.get(a.session_id)).toBe(a); // still known: its pty keeps running
    const b = owned(reg, 'bbbb2222-0000-4000-8000-000000000002');
    expect(reg.liveFor('T-002')!.session_id).toBe(b.session_id);
    // a hook of a repo-A session arriving while B is open goes to A, not B
    reg.applyHook(hook({ event: 'user-prompt-submit', task: 'T-002', session_id: 'hook-a2' }), repoA);
    expect(reg.list().map((s) => s.session_id)).toEqual([b.session_id]);
    reg.setRoot(WIN ? 'c:\\REPOA\\' : '/repoA/'); // same root, different spelling
    expect(reg.belongs(a.session_id)).toBe(true);
    expect(reg.list().map((s) => s.session_id)).toContain('hook-a2');
    expect(reg.liveFor('T-002')!.session_id).toBe(a.session_id);
  });

  it('R4: list() keeps the live sessions plus the newest ENDED_KEEP ended ones; listAll() everything', () => {
    const reg = new SessionRegistry();
    for (let i = 0; i < 30; i++) {
      const t = `2026-01-01T00:00:${String(i).padStart(2, '0')}+00:00`;
      reg.applyFile({ session_id: `e${i}`, task: null, state: 'ended', started: t, updated: t, cwd: '' });
    }
    reg.applyFile({ session_id: 'live', task: 'T-001', state: 'running', started: '2025-01-01T00:00:00+00:00', updated: '2025-01-01T00:00:00+00:00', cwd: '' });
    const l = reg.list();
    expect(l).toHaveLength(ENDED_KEEP + 1);
    expect(l.at(-1)!.session_id).toBe('live'); // oldest start, still listed because live
    expect(l.filter((s) => s.state === 'ended').map((s) => s.session_id)).toEqual(Array.from({ length: ENDED_KEEP }, (_, i) => `e${29 - i}`));
    expect(reg.listAll()).toHaveLength(31);
  });

  it('aliases: the new session id of an owned pty (after /clear) applies to the owner — one tab, hooks and files folded', () => {
    const reg = new SessionRegistry();
    const s = owned(reg);
    // the first hook of the new id may arrive before the alias is known → a hook-only session exists; alias folds it
    const fresh = 'a1a1a1a1-0000-4000-8000-000000000011';
    reg.applyHook(hook({ event: 'session-start', session_id: fresh, task: 'T-002', state: 'running' }));
    expect(reg.list()).toHaveLength(2);
    expect(reg.alias(fresh, s.session_id)).toBe(true);
    expect(reg.list().map((x) => x.session_id)).toEqual([s.session_id]);
    expect(reg.get(fresh)).toBe(s);
    expect(reg.has(fresh)).toBe(true);
    expect(reg.isOwned(fresh)).toBe(true);
    expect(reg.belongs(fresh)).toBe(true);
    expect(reg.applyHook(hook({ event: 'user-prompt-submit', session_id: fresh }))).toBe(s);
    expect(s.state).toBe('running');
    expect(reg.applyHook(hook({ event: 'stop', session_id: fresh, payload: { last_assistant_message: 'после clear' } }))).toBe(s);
    expect(s.last_message).toBe('после clear');
    // the session file of the alias id (written by the hook) describes the same pty
    const file = { session_id: fresh, task: 'T-002', state: 'needs_input' as const, started: nowIso(), updated: '2999-01-01T00:00:00+00:00', cwd: 'C:\\repo' };
    expect(reg.applyFile(file)).toBe(s);
    expect(s.state).toBe('needs_input');
    expect(reg.aliasesOf(s.session_id)).toEqual([fresh]);
    // guards
    expect(reg.alias(fresh, s.session_id)).toBe(false); // already bound
    expect(reg.alias('zzzz', 'not-owned')).toBe(false);
    const other = owned(reg, 'b2b2b2b2-0000-4000-8000-000000000012');
    expect(reg.alias(other.session_id, s.session_id)).toBe(false); // an owned id is never an alias
    // DELETE of the owner tombstones the alias too: a late ended file is ignored, a live hook re-adds it as its own session
    reg.remove(s.session_id);
    expect(reg.applyFile({ ...file, state: 'ended', updated: nowIso() })).toBeNull();
    expect(reg.applyHook(hook({ event: 'user-prompt-submit', session_id: fresh }))).not.toBeNull();
    expect(reg.get(fresh)!.session_id).toBe(fresh);
  });

  it('cwdIsWorktree', () => {
    expect(cwdIsWorktree('C:\\repo\\.qed\\wt\\T-042')).toBe(true);
    expect(cwdIsWorktree('/home/dev/repo/.qed/wt/T-042/src')).toBe(true);
    expect(cwdIsWorktree('C:\\repo')).toBe(false);
  });
});

describe('SessionRegistry: last_ask (where Claude waits for the user)', () => {
  const ASK = 'Тебе: выбрать TTL — 30 или 60 с?';
  const stop = (msg: string, extra: Partial<HookIngest> = {}) => hook({ event: 'stop', payload: { last_assistant_message: msg }, ...extra });

  it('Stop with a question → set; Stop without one → gone; user-prompt-submit → gone; repeated Stop takes the latest', () => {
    const reg = new SessionRegistry();
    const s = reg.applyHook(stop(`Прочитал код кэша.\n\n**${ASK}**`))!;
    expect(s.last_ask).toBe(ASK); // markdown marks dropped, the labelled line wins
    // a notification (permission prompt, idle) does not touch it
    reg.applyHook(hook({ event: 'notification', payload: { notification_type: 'idle_prompt' } }));
    expect(s.last_ask).toBe(ASK);
    // the user answers
    reg.applyHook(hook({ event: 'user-prompt-submit', payload: { prompt: '60' } }));
    expect(s.state).toBe('running');
    expect('last_ask' in s).toBe(false);
    // Stop without a question
    reg.applyHook(stop('Поставил TTL 60 с, тесты зелёные.'));
    expect('last_ask' in s).toBe(false);
    // repeated Stop (a blocked Stop makes Claude go on): the latest message decides
    reg.applyHook(stop('Запускать миграцию сейчас?'));
    expect(s.last_ask).toBe('Запускать миграцию сейчас?');
    reg.applyHook(stop('Миграцию запустил, жду ответа сервера.'));
    expect('last_ask' in s).toBe(false);
    // Stop with no message at all (older Claude Code): nothing is known about it — the question stays, as
    // `qed hook` keeps it in the session file (a restart must not bring back something else)
    reg.applyHook(stop('Вопрос: оставить старый индекс?'));
    reg.applyHook(hook({ event: 'stop', payload: {} }));
    expect(s.last_ask).toBe('Вопрос: оставить старый индекс?');
  });

  it('the hook value wins over the message ("" = asks nothing); user-prompt-submit clears even a value the hook sent', () => {
    const reg = new SessionRegistry();
    const s = reg.applyHook(stop('Какой TTL ставим?', { last_ask: 'Тебе: подтвердить удаление' }))!;
    expect(s.last_ask).toBe('Тебе: подтвердить удаление');
    reg.applyHook(stop('Какой TTL ставим?', { last_ask: '' }));
    expect('last_ask' in s).toBe(false);
    reg.applyHook(hook({ event: 'notification', payload: { notification_type: 'permission_prompt' }, last_ask: 'Тебе: разрешить запуск?' }));
    expect(s.last_ask).toBe('Тебе: разрешить запуск?');
    reg.applyHook(hook({ event: 'user-prompt-submit', last_ask: 'Тебе: разрешить запуск?' }));
    expect('last_ask' in s).toBe(false);
    // a hook-only session created by a Stop (the first event the server sees) gets it too
    const fresh = reg.applyHook(stop('Нужен ответ: какой порт?', { session_id: 'abab0000-0000-4000-8000-000000000001' }))!;
    expect(fresh.last_ask).toBe('Нужен ответ: какой порт?');
  });

  it('one line ≤ LIMITS.askChars whatever comes in', () => {
    const reg = new SessionRegistry();
    const s = reg.applyHook(stop('x', { last_ask: `Тебе: ${'очень длинный вопрос '.repeat(30)}\nвторая строка` }))!;
    expect(s.last_ask!.length).toBeLessThanOrEqual(LIMITS.askChars);
    expect(s.last_ask).not.toMatch(/\n/);
    expect(s.last_ask!.endsWith('…')).toBe(true);
    expect(askText(42)).toBe('');
    expect(askText('  a\n b ')).toBe('a b');
  });

  it('/clear or /resume replaces the conversation of an owned pty: the old question is gone, the tab stays live', () => {
    const reg = new SessionRegistry();
    const s = owned(reg);
    reg.applyHook(stop('Какой TTL ставим?', { session_id: s.session_id }));
    expect(s.last_ask).toBe('Какой TTL ставим?');
    // compaction keeps the conversation and the question
    reg.applyHook(hook({ event: 'session-start', session_id: s.session_id, state: 'waiting', payload: { source: 'compact' } }));
    expect(s.last_ask).toBe('Какой TTL ставим?');
    // the hook may still send the old value along with session-end(clear): ignored
    reg.applyHook(hook({ event: 'session-end', session_id: s.session_id, state: 'ended', payload: { reason: 'clear' }, last_ask: 'Какой TTL ставим?' }));
    expect(s.state).toBe('waiting');
    expect('last_ask' in s).toBe(false);
    // the new session id after /clear (alias) starts with source=clear
    reg.applyHook(stop('Запускать?', { session_id: s.session_id }));
    const fresh = 'cdcd0000-0000-4000-8000-000000000002';
    expect(reg.alias(fresh, s.session_id)).toBe(true);
    reg.applyHook(hook({ event: 'session-start', session_id: fresh, state: 'waiting', payload: { source: 'clear' } }));
    expect('last_ask' in s).toBe(false);
    // /resume of another conversation inside the pty
    reg.applyHook(stop('Запускать?', { session_id: fresh }));
    reg.applyHook(hook({ event: 'session-end', session_id: fresh, state: 'ended', payload: { reason: 'resume' } }));
    expect(s.state).toBe('waiting');
    expect('last_ask' in s).toBe(false);
  });

  it('an ended or crashed session keeps its last question (like last_message); a late hook after the pty exit still applies', () => {
    const reg = new SessionRegistry();
    const s = owned(reg);
    reg.applyHook(stop('Какой TTL ставим?', { session_id: s.session_id }));
    reg.applyHook(hook({ event: 'session-end', session_id: s.session_id, state: 'ended', payload: { reason: 'prompt_input_exit' } }));
    expect(s).toMatchObject({ state: 'ended', last_ask: 'Какой TTL ставим?' });
    reg.markExit(s.session_id, 1);
    expect(s).toMatchObject({ state: 'crashed', last_ask: 'Какой TTL ставим?' });
    reg.applyHook(hook({ event: 'user-prompt-submit', session_id: s.session_id }));
    expect(s.state).toBe('crashed');
    expect('last_ask' in s).toBe(false);
  });

  it('session files: written and read like last_message; a strictly newer file is the snapshot; an old-format file has none', () => {
    const reg = new SessionRegistry();
    const s = owned(reg);
    reg.applyHook(stop('Какой TTL ставим?', { session_id: s.session_id }));
    // the server writes it into the file and reads it back
    const f = infoToFile(s);
    expect(f.last_ask).toBe('Какой TTL ставим?');
    expect(fileToInfo(f).last_ask).toBe('Какой TTL ставим?');
    // a file of the old format (before last_ask) → no field, nothing breaks
    const old: SessionFile = { session_id: 'old00000-0000-4000-8000-000000000001', task: 'T-001', state: 'waiting', started: nowIso(), updated: nowIso(), cwd: 'C:\\repo', last_message: 'Готов, жду ответа' };
    const oldInfo = reg.applyFile(old)!;
    expect(oldInfo.last_message).toBe('Готов, жду ответа');
    expect('last_ask' in oldInfo).toBe(false);
    // junk in a hand-edited file is not passed to the UI
    expect('last_ask' in fileToInfo({ ...old, last_ask: 42 as unknown as string })).toBe(false);
    // an older file is ignored (the question stays)
    expect(reg.applyFile({ ...f, updated: '2000-01-01T00:00:00+00:00' })).toBeNull();
    expect(s.last_ask).toBe('Какой TTL ставим?');
    // a newer file without last_ask (the hook removed it: the user answered in a terminal whose hook did not reach us)
    reg.applyFile({ ...f, state: 'running', last_ask: undefined, updated: '2999-01-01T00:00:00+00:00' });
    expect(s.state).toBe('running');
    expect('last_ask' in s).toBe(false);
    // a newer file with a question
    reg.applyFile({ ...f, state: 'waiting', last_ask: 'Нужен ответ: какой порт?', updated: '2999-01-02T00:00:00+00:00' });
    expect(s.last_ask).toBe('Нужен ответ: какой порт?');
    // a newer `ended`/clear file of an owned pty: still live, the old question is gone even if the file kept it
    reg.applyFile({ ...f, state: 'ended', end_reason: 'clear', last_ask: 'Нужен ответ: какой порт?', updated: '2999-01-03T00:00:00+00:00' });
    expect(s.state).toBe('waiting');
    expect('last_ask' in s).toBe(false);
  });

  it('server restart: a dead live session from its file becomes ended and keeps the question; a living one shows it as is', () => {
    const reg = new SessionRegistry();
    const base: SessionFile = { session_id: 'dead0000-0000-4000-8000-000000000001', task: 'T-002', state: 'waiting', started: nowIso(), updated: nowIso(), cwd: 'C:\\repo', pid: 999_999_999, last_ask: 'Какой TTL ставим?' };
    const dead = reg.applyFile(base, null, { restart: true })!;
    expect(dead).toMatchObject({ state: 'ended', end_reason: END_REASON_RESTART, last_ask: 'Какой TTL ставим?' });
    expect(infoToFile(dead).last_ask).toBe('Какой TTL ставим?'); // rewritten file keeps it
    const alive = reg.applyFile({ ...base, session_id: 'live0000-0000-4000-8000-000000000002', pid: process.pid }, null, { restart: true })!;
    expect(alive).toMatchObject({ state: 'waiting', last_ask: 'Какой TTL ставим?' });
    // the file of a conversation left by /clear (the hook may keep the question there): not shown after a restart
    const cleared = reg.applyFile({ ...base, session_id: 'clr00000-0000-4000-8000-000000000003', state: 'ended', end_reason: 'clear' }, null, { restart: true })!;
    expect(cleared.state).toBe('ended');
    expect('last_ask' in cleared).toBe(false);
  });

  it('the server rewriting a file keeps what only the hook writes: kind (same task), background_kinds while background', () => {
    const now = nowIso();
    const info: SessionInfo = { session_id: 'kind0000-0000-4000-8000-000000000001', task: 'T-002', state: 'background', started: now, updated: now, cwd: 'C:\\repo', cols: 120, rows: 30, worktree: false, pid: 7 };
    const disk: SessionFile = { session_id: info.session_id, task: 'T-002', state: 'background', started: now, updated: now, cwd: 'C:\\repo', kind: 'analysis', background_kinds: ['subagent', 'shell'] };
    const f = sessionFileOver(info, disk);
    expect(f).toEqual({ ...infoToFile(info), kind: 'analysis', background_kinds: ['subagent', 'shell'] });
    f.background_kinds!.push('monitor');
    expect(disk.background_kinds).toEqual(['subagent', 'shell']); // a copy
    // another state: the background kinds go, the kind stays
    const ended = sessionFileOver({ ...info, state: 'ended', ended: now, end_reason: 'exit' }, disk);
    expect(ended.kind).toBe('analysis');
    expect('background_kinds' in ended).toBe(false);
    expect('background_kinds' in sessionFileOver({ ...info, state: 'running' }, disk)).toBe(false);
    // a kind told about another task (a chat bound to a task later) is none; a kind a newer hook knows stays as written
    expect('kind' in sessionFileOver(info, { ...disk, task: 'T-001' })).toBe(false);
    expect(sessionFileOver(info, { ...disk, kind: 'research' as unknown as SessionFile['kind'] }).kind).toBe('research');
    // the mark of the closed records the session was told (T-059) stays, whatever the state
    const told = '2026-10-25T11:00:00.123Z';
    expect(sessionFileOver({ ...info, state: 'waiting' }, { ...disk, records_told_at: told }).records_told_at).toBe(told);
    // no file yet, or none of these fields: exactly what memory has
    expect(sessionFileOver(info, null)).toEqual(infoToFile(info));
    expect(sessionFileOver(info, { ...disk, kind: undefined, background_kinds: [] })).toEqual(infoToFile(info));
  });

  it('T-215: the server rewriting a file keeps the entries the last Stop listed, whatever the state — the diagnostics and the age of a monitor', () => {
    const now = nowIso();
    const info: SessionInfo = { session_id: 'bgtk0000-0000-4000-8000-000000000001', task: 'T-002', state: 'waiting', started: now, updated: now, cwd: 'C:\\repo', cols: 120, rows: 30, worktree: false, pid: 7 };
    const entry = { id: 's1', type: 'monitor', status: 'running', description: 'live updates for artifact https://example.invalid/code/artifact/x (watch)', seen: '2026-11-08T13:03:55.000Z', kind: 'watch' };
    const disk: SessionFile = { session_id: info.session_id, task: 'T-002', state: 'waiting', started: now, updated: now, cwd: 'C:\\repo', background_tasks: [entry] };
    const f = sessionFileOver(info, disk);
    expect(f.background_tasks).toEqual([entry]);
    f.background_tasks![0].kind = 'monitor';
    expect(entry.kind).toBe('watch'); // a copy
    expect(sessionFileOver({ ...info, state: 'ended', ended: now, end_reason: 'exit' }, disk).background_tasks).toEqual([entry]);
    // a broken list on disk: what is an object stays, the rest goes
    const broken = { ...disk, background_tasks: [null, entry, 'x'] as unknown as SessionFile['background_tasks'] };
    expect(sessionFileOver(info, broken).background_tasks).toEqual([entry]);
    expect('background_tasks' in sessionFileOver(info, { ...disk, background_tasks: 'x' as unknown as SessionFile['background_tasks'] })).toBe(false);
  });
});

describe('pty spawn error text', () => {
  it('node-pty «File not found» becomes «файл не найден: <путь>» (its own path loses a backslash); other errors keep the path last', () => {
    expect(spawnErrorText('File not found: C:\\nonexistentclaude.exe', 'C:\\nonexistent\\claude.exe')).toBe('файл не найден: C:\\nonexistent\\claude.exe');
    expect(spawnErrorText('Cannot create process, error code: 5', 'C:\\x\\claude.exe')).toBe('Cannot create process, error code: 5 (C:\\x\\claude.exe)');
    expect(spawnErrorText('  ', '/usr/bin/claude')).toBe('причина не указана (/usr/bin/claude)');
  });
});

describe('graph', () => {
  it('builds task edges and record nodes on demand', () => {
    const tasks = listTasks(FIX_REPO);
    const records = listRecords(FIX_REPO).map((r) => ({ id: r.id, task: r.task, title: r.title, status: r.status, supersedes: r.supersedes }));
    const now = nowIso();
    const sessions: SessionInfo[] = [
      { session_id: 'a', task: 'T-002', state: 'running', started: now, updated: now, cwd: '', cols: 0, rows: 0, worktree: false },
      { session_id: 'b', task: 'T-002', state: 'needs_input', started: now, updated: now, cwd: '', cols: 0, rows: 0, worktree: false },
      { session_id: 'c', task: 'T-001', state: 'ended', started: now, updated: now, cwd: '', cols: 0, rows: 0, worktree: false },
    ];
    const g = buildGraph(tasks, records, sessions, false);
    expect(g.nodes.map((n) => n.id)).toEqual(['T-001', 'T-002', 'T-003']);
    expect(g.edges).toEqual(
      expect.arrayContaining([
        { from: 'T-002', to: 'T-001', kind: 'parent' },
        { from: 'T-003', to: 'T-002', kind: 'parent' },
        { from: 'T-003', to: 'T-002', kind: 'depends_on' },
        { from: 'T-003', to: 'T-001', kind: 'related' },
      ]),
    );
    expect(g.edges).toHaveLength(4);
    expect(g.nodes.find((n) => n.id === 'T-002')).toMatchObject({ live: 'needs_input', decisions: 1 });
    expect(g.nodes.find((n) => n.id === 'T-001')).toMatchObject({ live: null, decisions: 1 });
    expect(liveStateFor('T-003', sessions)).toBeNull();
    // waiting for subagents is live, quieter than waiting for the user, louder than plain running
    const bg = (id: string, state: SessionInfo['state']): SessionInfo => ({ session_id: id, task: 'T-003', state, started: now, updated: now, cwd: '', cols: 0, rows: 0, worktree: false });
    expect(liveStateFor('T-003', [bg('x', 'background')])).toBe('background');
    expect(liveStateFor('T-003', [bg('x', 'running'), bg('y', 'background')])).toBe('background');
    expect(liveStateFor('T-003', [bg('x', 'background'), bg('y', 'waiting')])).toBe('waiting');

    const g2 = buildGraph(tasks, records, sessions, true);
    expect(g2.nodes.filter((n) => n.kind === 'record').map((n) => n.id)).toEqual(['D-2026-10-15-T001', 'D-2026-10-18-T002']);
    expect(g2.edges).toEqual(expect.arrayContaining([{ from: 'D-2026-10-15-T001', to: 'T-001', kind: 'decision' }]));
    // dangling targets are dropped
    const g3 = buildGraph([{ ...tasks[2], parent: 'T-999', depends_on: ['T-998'] }], [], [], false);
    expect(g3.edges).toEqual([]);
  });
});

describe('records', () => {
  it('summary = first 3 non-empty lines of «Решение», comments stripped', () => {
    const [r1, r2] = listRecords(FIX_REPO);
    expect(recordSummary(r1)).toBe('Markdown-файл на сущность с YAML frontmatter: человек читает, git мержит построчно, параллельные worktree пишут разные файлы.');
    expect(recordSummary(r2)).toBe('Кэш в Map с TTL 60 с внутри процесса: один процесс, перезапуск сбрасывает кэш, это приемлемо.');
    const long = parseRecordText(fs.readFileSync(r2.path, 'utf8').replace('## Решение\n', '## Решение\nодин\n\nдва\nтри\nчетыре\n'));
    expect(recordSummary(long)).toBe('один\nдва\nтри');
    expect(recordSummary({ ...r2, body: '## Доказательства\nx' })).toBe('');
  });

  it('T-208: the parts of a summary taken from the body are kept while the body is the same — another body, another summary; callers get copies', () => {
    const [, r2] = listRecords(FIX_REPO);
    const a = toSummary(r2, false);
    expect(a.summary).toBe(recordSummary(r2));
    a.revises.push('D-чужая');
    a.built_on.push('D-чужая');
    const b = toSummary(r2, true);
    expect(b).toMatchObject({ stale: true, summary: a.summary, revises: [], built_on: [] });
    const changed = { ...r2, body: r2.body.replace('## Решение\n', '## Решение\nНовая первая строка\n') };
    expect(toSummary(changed, false).summary.split('\n')[0]).toBe('Новая первая строка');
    expect(toSummary(r2, false).summary).toBe(a.summary);
  });

  it('R9/T-054: stale = a file changed by a commit descending from the record commit, even within the same second — worked out in the background', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-stale-'));
    initCachedTestRepo(dir);
    fs.writeFileSync(path.join(dir, 'a.ts'), '1\n');
    commit(dir, 'init');
    const r = rec('D-2026-10-21-T001', ['a.ts']);
    const changes: string[][] = [];
    const s = new StaleService(dir, { onChange: (ids) => changes.push(ids) });
    try {
      const head = () => gitOk(['rev-parse', 'HEAD'], dir);
      expect(s.flag(r, head())).toBe(false);
      expect(await settled(s, [r], head())).toEqual({ [r.id]: false }); // no record commit
      // the record commit and everything after it carry the SAME timestamp: ordering by seconds would never see staleness
      const env = { GIT_AUTHOR_DATE: '2030-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' };
      const c = (msg: string) => {
        git(['add', '-A'], dir);
        expect(git(['commit', '-q', '-m', msg], dir, { env }).code).toBe(0);
      };
      fs.writeFileSync(path.join(dir, 'a.ts'), '2\n');
      c('T-001: x [D-2026-10-21-T001]');
      expect(await settled(s, [r], head())).toEqual({ [r.id]: false }); // touched by the record commit itself
      fs.writeFileSync(path.join(dir, 'b.ts'), '1\n');
      c('unrelated');
      expect(await settled(s, [r], head())).toEqual({ [r.id]: false });
      expect(changes).toEqual([]);
      fs.writeFileSync(path.join(dir, 'a.ts'), '3\n');
      c('later change');
      expect(await settled(s, [r], head())).toEqual({ [r.id]: true });
      expect(changes).toEqual([[r.id]]);
      expect(await settled(s, [{ ...r, files: [] }], head())).toEqual({ [r.id]: false });
      expect(s.flag(r, null)).toBe(false); // no commits, no git repo
    } finally {
      s.dispose();
    }
  });

  it('T-054: a state never waits for git — the last pass answers at once; a pass only for a new HEAD or new files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-stale-'));
    initCachedTestRepo(dir);
    fs.writeFileSync(path.join(dir, 'a.ts'), '1\n');
    commit(dir, 'T-001: a [D-2026-10-21-T001]');
    fs.writeFileSync(path.join(dir, 'a.ts'), '2\n');
    commit(dir, 'later');
    const r = rec('D-2026-10-21-T001', ['a.ts']);
    const head = gitOk(['rev-parse', 'HEAD'], dir);
    const s = new StaleService(dir);
    try {
      expect(s.flags([r], head).get(r.id)).toBe(false);
      expect(s.gitCalls).toBe(0); // nothing ran inside the call
      await s.idle();
      expect(s.flags([r], head).get(r.id)).toBe(true);
      const calls = s.gitCalls;
      for (let i = 0; i < 20; i++) expect(s.flags([r], head).get(r.id)).toBe(true);
      await s.idle();
      expect([s.gitCalls, s.passes]).toEqual([calls, 1]);
      // other files of the record → one more pass; an empty list forgets every record
      s.flags([{ ...r, files: ['a.ts', 'b.ts'] }], head);
      await s.idle();
      expect(s.passes).toBe(2);
      expect(s.flags([], head).size).toBe(0);
      s.dispose();
      s.flags([r], 'f'.repeat(40));
      await s.idle();
      expect(s.passes).toBe(2); // disposed: no pass, no git
    } finally {
      s.dispose();
    }
  });

  // Each new HEAD is checked against fresh git history. The full sequence took 32 s in the parallel Windows run (20.11).
  it('T-054: after every move of main the flags are the ones of the synchronous definition — merges, a fast-forward onto a branch that merged main in, a folder, a wildcard, a revert', { timeout: 120_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-stale-'));
    initCachedTestRepo(dir);
    const w = (f: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), text);
    };
    const sh = (...args: string[]) => {
      const res = git(args, dir);
      expect(res.code, `git ${args.join(' ')}: ${res.stderr}`).toBe(0);
    };
    const ci = (msg: string) => {
      sh('add', '-A');
      sh('commit', '-q', '-m', msg);
    };
    const records = [
      rec('D-2026-10-21-T001', ['a.ts', 'c/x.ts']),
      rec('D-2026-10-21-T002', ['b.ts']),
      rec('D-2026-10-21-T003', ['a.ts']),
      rec('D-2026-10-21-T004', ['c/']),
      rec('D-2026-10-21-T005', ['c/*.ts']),
      rec('D-2026-10-21-T006', ['a.ts']), // a draft: no commit names it
      rec('D-2026-10-21-T007', ['gone.ts']),
    ];
    const s = new StaleService(dir);
    const steps: Array<{ incremental: number; fresh: number }> = [];
    const check = async () => {
      const h = gitOk(['rev-parse', 'main'], dir);
      const want = staleAllAt(dir, records, h);
      const before = s.gitCalls;
      const fresh = new StaleService(dir);
      try {
        const [incRes, freshRes] = await Promise.all([settled(s, records, h), settled(fresh, records, h)]);
        expect(incRes, `main ${h.slice(0, 7)}`).toEqual(want);
        expect(freshRes).toEqual(want);
        steps.push({ incremental: s.gitCalls - before, fresh: fresh.gitCalls });
      } finally {
        fresh.dispose();
      }
      return want;
    };
    try {
      w('a.ts', 'a1\na2\na3\na4\na5\n');
      w('b.ts', 'b1\n');
      w('c/x.ts', 'x1\n');
      w('d.ts', 'd1\n');
      ci('init');
      w('c/z.ts', 'z1\n');
      ci('T-004: c [D-2026-10-21-T004] [D-2026-10-21-T005] [D-2026-10-21-T007]');
      await check();
      sh('branch', 'qed/T-003');
      // T-001 in its branch, merged --no-ff
      sh('checkout', '-q', '-b', 'qed/T-001');
      w('a.ts', 'A1\na2\na3\na4\na5\n');
      w('c/x.ts', 'x2\n');
      ci('T-001: a [D-2026-10-21-T001]');
      sh('checkout', '-q', 'main');
      sh('merge', '-q', '--no-ff', '-m', 'Слияние ветки qed/T-001', 'qed/T-001');
      await check();
      // a commit on main of a file no record names: every other answer is reused
      w('d.ts', 'd2\n');
      ci('main: d');
      await check();
      // T-003, forked before T-001, changes another line of a.ts: the merge differs from both parents
      sh('checkout', '-q', 'qed/T-003');
      w('a.ts', 'a1\na2\na3\na4\nA5\n');
      ci('T-003: a5 [D-2026-10-21-T003]');
      sh('checkout', '-q', 'main');
      sh('merge', '-q', '--no-ff', '-m', 'Слияние ветки qed/T-003', 'qed/T-003');
      await check();
      // T-002 merges main into itself, then main fast-forwards onto it: main's first-parent line leaves the old main
      sh('checkout', '-q', '-b', 'qed/T-002');
      w('b.ts', 'b2\n');
      ci('T-002: b');
      sh('checkout', '-q', 'main');
      w('c/y.ts', 'y1\n');
      ci('main: c/y');
      await check();
      sh('checkout', '-q', 'qed/T-002');
      sh('merge', '-q', '--no-ff', '-m', "Merge branch 'main' into qed/T-002", 'main');
      w('b.ts', 'b3\n');
      ci('T-002: b3 [D-2026-10-21-T002]');
      sh('checkout', '-q', 'main');
      sh('merge', '-q', '--ff-only', 'qed/T-002');
      await check();
      // a change and its revert: the same content, a newer commit
      const a = fs.readFileSync(path.join(dir, 'a.ts'), 'utf8');
      w('a.ts', 'Z\n');
      ci('main: a changed');
      w('a.ts', a);
      ci('main: a back');
      const last = await check();
      // the history is not degenerate: both answers occur
      expect(Object.values(last)).toEqual(expect.arrayContaining([true, false]));
      // the commit of an unnamed file reused every answer the previous HEAD had
      expect(steps[2].incremental).toBeLessThan(steps[2].fresh);
    } finally {
      s.dispose();
    }
  });
});

/**
 * The synchronous definition the background pass keeps (the server's `computeStale` before T-054), at `head`: the
 * newest commit naming each record, the newest commit per file at `head`, ancestry. Uses one `git log --all` to read
 * commit subjects and the parent DAG so all records at `head` share the walk instead of spawning ~20 git processes per step.
 */
function staleAllAt(dir: string, records: readonly { id: string; files: readonly string[] }[], head: string): Record<string, boolean> {
  const parents = new Map<string, string[]>();
  const rcById = new Map<string, string>();
  const raw = git(['log', '--all', '--format=%H%x1f%P%x1f%B%x1e'], dir).stdout;
  for (const chunk of raw.split('\x1e')) {
    const parts = chunk.split('\x1f');
    if (parts.length < 3) continue;
    const hash = parts[0].trim();
    if (!hash) continue;
    parents.set(hash, parts[1].trim() ? parts[1].trim().split(' ') : []);
    const msg = parts[2];
    for (const r of records) {
      if (!rcById.has(r.id) && msg.includes(`[${r.id}]`)) rcById.set(r.id, hash);
    }
  }
  const isAncestor = (anc: string, desc: string): boolean => {
    const seen = new Set<string>([desc]);
    const queue = [desc];
    while (queue.length) {
      const cur = queue.pop()!;
      if (cur === anc) return true;
      for (const p of parents.get(cur) ?? []) {
        if (!seen.has(p)) {
          seen.add(p);
          queue.push(p);
        }
      }
    }
    return false;
  };
  const lastTouch = new Map<string, string>();
  const out: Record<string, boolean> = {};
  for (const r of records) {
    const rc = rcById.get(r.id);
    if (!rc || r.files.length === 0) {
      out[r.id] = false;
      continue;
    }
    let stale = false;
    for (const f of r.files) {
      let lc = lastTouch.get(f);
      if (lc === undefined) {
        lc = git(['log', '-n', '1', '--format=%H', head, '--', f], dir).stdout.trim();
        lastTouch.set(f, lc);
      }
      if (!lc || lc === rc) continue;
      if (isAncestor(rc, lc)) {
        stale = true;
        break;
      }
    }
    out[r.id] = stale;
  }
  return out;
}

function rec(id: string, files: string[]): DecisionRecord {
  return { ...listRecords(FIX_REPO)[0], id, files };
}

/** The flags of `records` once the pass `head` needs is over. */
async function settled(s: StaleService, records: DecisionRecord[], head: string): Promise<Record<string, boolean>> {
  s.flags(records, head);
  await s.idle();
  return Object.fromEntries(s.flags(records, head));
}

describe('GitHeadCache', () => {
  /** What the server asked git before T-054. */
  const asGit = (dir: string): HeadInfo => {
    const h = git(['rev-parse', 'HEAD'], dir);
    const b = git(['rev-parse', '--abbrev-ref', 'HEAD'], dir);
    return { head: h.code === 0 && h.stdout.trim() ? h.stdout.trim() : null, branch: b.code === 0 && b.stdout.trim() ? b.stdout.trim() : null };
  };

  it('B5/R7/T-054: HEAD and branch from the files git keeps them in — no git process, the answer git gives', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-head-'));
    initCachedTestRepo(dir);
    const cache = new GitHeadCache(dir);
    expect(cache.get()).toEqual({ head: null, branch: null }); // no commits yet
    expect(asGit(dir)).toEqual({ head: null, branch: null });
    fs.writeFileSync(path.join(dir, 'a.txt'), '1\n');
    commit(dir, 'one');
    const h1 = cache.get();
    expect(h1).toEqual(asGit(dir));
    expect(h1.branch).toBe('main');
    expect(h1.head).toMatch(/^[0-9a-f]{40}$/);
    fs.writeFileSync(path.join(dir, 'a.txt'), '2\n');
    commit(dir, 'two');
    expect(cache.get()).toEqual(asGit(dir));
    expect(cache.get().head).not.toBe(h1.head);
    // packed refs: the loose file is gone; a newer commit writes a loose one over the packed
    expect(git(['pack-refs', '--all'], dir).code).toBe(0);
    expect(fs.existsSync(path.join(dir, '.git', 'refs', 'heads', 'main'))).toBe(false);
    expect(cache.get()).toEqual(asGit(dir));
    fs.writeFileSync(path.join(dir, 'a.txt'), '3\n');
    commit(dir, 'three');
    expect(cache.get()).toEqual(asGit(dir));
    // a branch with a folder in its name, a detached HEAD
    expect(git(['checkout', '-q', '-b', 'feature/x'], dir).code).toBe(0);
    expect(cache.get()).toEqual({ head: asGit(dir).head, branch: 'feature/x' });
    expect(git(['checkout', '-q', '--detach'], dir).code).toBe(0);
    expect(cache.get()).toEqual(asGit(dir));
    expect(cache.get().branch).toBe('HEAD');
    // a worktree: its own HEAD, the refs of the main checkout
    const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qed-head-wt-')), 'wt');
    expect(git(['worktree', 'add', '-q', '-b', 'other', wt, 'main'], dir).code).toBe(0);
    expect(new GitHeadCache(wt).get()).toEqual(asGit(wt));
    expect(new GitHeadCache(wt).get().branch).toBe('other');
    expect(cache.gitCalls).toBe(0);
    // not a git repo: nulls, no throw
    expect(new GitHeadCache(fs.mkdtempSync(path.join(os.tmpdir(), 'qed-nogit-'))).get()).toEqual({ head: null, branch: null });
  });

  it('T-054: a layout the files do not answer (reftable) — git in the background, the new answer through onChange', async (ctx) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-head-rt-'));
    if (git(['init', '-q', '-b', 'main', '--ref-format=reftable', dir], os.tmpdir()).code !== 0) ctx.skip(); // git older than 2.45
    for (const [k, v] of [['user.name', 'qed-test'], ['user.email', 'qed-test@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) gitOk(['config', k, v], dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), '1\n');
    commit(dir, 'one');
    const told = new Promise<HeadInfo>((resolve) => {
      const cache = new GitHeadCache(dir, { onChange: resolve });
      expect(cache.get()).toEqual({ head: null, branch: null }); // nothing known yet, nothing waited for
      expect(cache.gitCalls).toBe(2);
    });
    expect(await told).toEqual(asGit(dir));
  });
});

describe('origin', () => {
  it('B7: no Origin and local http origins pass, everything else is refused', () => {
    const own = [4242];
    expect(originAllowed(undefined, own)).toBe(true);
    expect(originAllowed('', own)).toBe(true);
    for (const ok of ['http://127.0.0.1:4242', 'http://[::1]:4242', 'http://LOCALHOST:4242']) expect(originAllowed(ok, own), ok).toBe(true);
    for (const bad of ['http://evil.example', 'null', 'file://', 'http://localhost.evil.com', 'ws://localhost:4242', 'chrome-extension://abc', 'http://127.0.0.1.nip.io'])
      expect(originAllowed(bad, own), bad).toBe(false);
  });

  it('T-185: a page of another local port (a dev server of another project) is refused; vite only when let in', () => {
    for (const bad of ['http://localhost:5173', 'http://127.0.0.1:3000', 'https://localhost', 'http://localhost']) expect(originAllowed(bad, [4242]), bad).toBe(false);
    expect(originAllowed('http://localhost:5173', [4242, 5173])).toBe(true);
    expect(originAllowed('http://localhost', [80])).toBe(true);
    expect(originAllowed('https://localhost', [443])).toBe(true);
  });
});

describe('picker', () => {
  it('builds a STA PowerShell command: TopMost hidden owner, escaped literals, UTF-16 encoded command', () => {
    const script = pickerScript("C:\\repo's", 'QED: выбери папку');
    expect(script).toContain("$d.SelectedPath = 'C:\\repo''s'");
    expect(script).toContain("$d.Description = 'QED: выбери папку'");
    expect(script).toContain('$owner.TopMost = $true');
    expect(script).toContain('$d.ShowNewFolderButton = $true');
    expect(script).toContain('ShowDialog($owner)');
    const args = powershellArgs(script);
    expect(args.slice(0, 6)).toEqual(['-NoProfile', '-NoLogo', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
    expect(Buffer.from(args[6], 'base64').toString('utf16le')).toBe(script);
    expect(powershellPicker().available).toBe(process.platform === 'win32');
  });
});

describe('loaders', () => {
  it('tolerates a broken task file and overlays worktree copies by `updated`', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-load-'));
    fs.cpSync(FIX_REPO, dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.qed', 'tasks', 'T-009.md'), 'no frontmatter\n');
    const wt = path.join(dir, '.qed', 'wt', 'T-003');
    fs.mkdirSync(path.join(wt, '.qed', 'tasks'), { recursive: true });
    const t3 = fs.readFileSync(path.join(dir, '.qed', 'tasks', 'T-003.md'), 'utf8');
    fs.writeFileSync(path.join(wt, '.qed', 'tasks', 'T-003.md'), t3.replace('status: backlog', 'status: doing').replace('updated: 2026-10-20T15:00:00+03:00', 'updated: 2026-10-22T15:00:00+03:00'));
    const { tasks, problems } = loadTasks(dir);
    expect(problems).toHaveLength(1);
    expect(problems[0].file).toMatch(/T-009\.md$/);
    expect(tasks.map((t) => t.id)).toEqual(['T-001', 'T-002', 'T-003']);
    expect(tasks[2].status).toBe('doing');
    expect(tasks[2].path).toMatch(/[\\/]wt[\\/]T-003[\\/]/);
  });

  it('B1: the worktree copy of its own task wins on a tie and even when main is newer; foreign cards there lose unless really newer', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-overlay-'));
    fs.cpSync(FIX_REPO, dir, { recursive: true });
    const wt = path.join(dir, '.qed', 'wt', 'T-003');
    fs.mkdirSync(path.join(wt, '.qed', 'tasks'), { recursive: true });
    const read = (id: string) => fs.readFileSync(taskPath(dir, id), 'utf8');
    // own card in its worktree: `qed start` wrote doing + session there; same `updated` second as main (tie)
    fs.writeFileSync(taskPath(wt, 'T-003'), read('T-003').replace('status: backlog', 'status: doing').replace('sessions: []', 'sessions:\n  - 9e9e9e9e-0000-4000-8000-000000000001'));
    // main copy rewritten later by `qed link` (newer `updated`, linked: true)
    fs.writeFileSync(taskPath(dir, 'T-003'), read('T-003').replace('linked: false', 'linked: true').replace('updated: 2026-10-20T15:00:00+03:00', 'updated: 2030-01-01T00:00:00+03:00'));
    // foreign cards inside the worktree: a HEAD snapshot of T-002 (identical) and a T-001 really changed there (newer)
    fs.writeFileSync(taskPath(wt, 'T-002'), read('T-002'));
    fs.writeFileSync(taskPath(wt, 'T-001'), read('T-001').replace('status: done', 'status: dropped').replace('updated: 2026-10-15T18:30:00+03:00', 'updated: 2030-06-01T00:00:00+03:00'));
    const { tasks } = loadTasks(dir);
    const t3 = tasks.find((t) => t.id === 'T-003')!;
    expect(t3).toMatchObject({ status: 'doing', linked: false, sessions: ['9e9e9e9e-0000-4000-8000-000000000001'] });
    expect(t3.path).toBe(taskPath(wt, 'T-003'));
    expect(tasks.find((t) => t.id === 'T-002')!.path).toBe(taskPath(dir, 'T-002')); // tie → main
    expect(tasks.find((t) => t.id === 'T-001')).toMatchObject({ status: 'dropped' }); // newer foreign copy → fallback by `updated`
    expect(loadTask(dir, 'T-003')!.status).toBe('doing');
  });

  it('T-054: a file is parsed again only when it changes — through the store, in place with the same size, added, broken, removed; callers get copies', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-parsed-'));
    fs.cpSync(FIX_REPO, dir, { recursive: true });
    const first = loadTasks(dir).tasks;
    const title = first[0].title;
    first[0].title = 'чужая правка';
    first[0].tags.push('чужой тег');
    expect(loadTasks(dir).tasks[0]).toMatchObject({ title, tags: readTask(dir, first[0].id).tags });
    const recs = loadRecords(dir).records;
    recs[0].files.push('чужой.ts');
    expect(loadRecords(dir).records[0].files).not.toContain('чужой.ts');
    // through the store: a temp file and a rename
    writeTask(dir, { ...readTask(dir, 'T-002'), title: 'Новое название' });
    expect(loadTask(dir, 'T-002')!.title).toBe('Новое название');
    // in place, the same size, right after a load: within the same tick of the write time
    const file = taskPath(dir, 'T-003');
    expect(loadTask(dir, 'T-003')!.status).toBe('backlog');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('status: backlog', 'status: dropped'));
    expect(loadTask(dir, 'T-003')!.status).toBe('dropped');
    // a new card, then broken, then removed
    fs.writeFileSync(taskPath(dir, 'T-004'), fs.readFileSync(taskPath(dir, 'T-002'), 'utf8').replace('id: T-002', 'id: T-004'));
    expect(loadTasks(dir).tasks.map((t) => t.id)).toEqual(['T-001', 'T-002', 'T-003', 'T-004']);
    fs.writeFileSync(taskPath(dir, 'T-004'), 'no frontmatter\n');
    for (let i = 0; i < 2; i++) expect(loadTasks(dir).problems.map((p) => path.basename(p.file))).toEqual(['T-004.md']);
    fs.rmSync(taskPath(dir, 'T-004'));
    expect(loadTasks(dir)).toMatchObject({ problems: [] });
    expect(loadTasks(dir).tasks.map((t) => t.id)).toEqual(['T-001', 'T-002', 'T-003']);
  });

  it('T-208: one card or record — the answer of the whole overlay from its own copies, a stat per checkout whatever the number of cards', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-one-'));
    fs.cpSync(FIX_REPO, dir, { recursive: true });
    const tasks = path.join(dir, '.qed', 'tasks');
    const recs = path.join(dir, '.qed', 'decisions');
    const card2 = fs.readFileSync(taskPath(dir, 'T-002'), 'utf8');
    const rec = fs.readdirSync(recs).find((f) => f.endsWith('.md'))!;
    const recId = rec.replace(/\.md$/, '');
    const recText = fs.readFileSync(path.join(recs, rec), 'utf8');
    // a project with a history: dozens of cards and records
    for (let i = 10; i < 60; i++) fs.writeFileSync(path.join(tasks, `T-0${i}.md`), card2.replaceAll('T-002', `T-0${i}`));
    for (let i = 10; i < 60; i++) fs.writeFileSync(path.join(recs, `D-2026-10-20-T0${i}.md`), recText.replaceAll(recId, `D-2026-10-20-T0${i}`));
    // two worktrees: copies of every file (a HEAD snapshot), their own card changed, a foreign card really newer, a record
    // only there, a broken copy, and a main card with its merge flag
    const wts = ['T-003', 'T-020'].map((id) => path.join(dir, '.qed', 'wt', id));
    for (const wt of wts) {
      fs.cpSync(tasks, path.join(wt, '.qed', 'tasks'), { recursive: true });
      fs.cpSync(recs, path.join(wt, '.qed', 'decisions'), { recursive: true });
    }
    const [wt3, wt20] = wts;
    fs.writeFileSync(taskPath(wt3, 'T-003'), fs.readFileSync(taskPath(dir, 'T-003'), 'utf8').replace('status: backlog', 'status: doing'));
    fs.writeFileSync(taskPath(wt20, 'T-011'), fs.readFileSync(taskPath(dir, 'T-011'), 'utf8').replace(/updated: .*/, 'updated: 2031-01-01T00:00:00+03:00').replace(/title: .*/, 'title: "Новее в копии"'));
    fs.writeFileSync(path.join(wt20, '.qed', 'decisions', 'D-2026-11-07-T020.md'), recText.replaceAll(recId, 'D-2026-11-07-T020'));
    fs.writeFileSync(taskPath(wt3, 'T-012'), 'no frontmatter\n');
    fs.writeFileSync(taskPath(dir, 'T-013'), fs.readFileSync(taskPath(dir, 'T-013'), 'utf8').replace('merge: none', 'merge: pending'));

    const all = loadTasks(dir).tasks;
    const records = loadRecords(dir).records;
    for (const t of all) expect(loadTask(dir, t.id), t.id).toEqual(t);
    for (const r of records) expect(loadRecord(dir, r.id), r.id).toEqual(r);
    expect(loadTask(dir, 'T-003')).toMatchObject({ status: 'doing' });
    expect(loadTask(dir, 'T-011')).toMatchObject({ title: 'Новее в копии' });
    expect(loadTask(dir, 'T-013')).toMatchObject({ merge: 'pending' });
    expect(loadRecord(dir, 'D-2026-11-07-T020')!.path).toBe(path.join(wt20, '.qed', 'decisions', 'D-2026-11-07-T020.md'));
    expect(loadTask(dir, 'T-999')).toBeNull();
    expect(loadRecord(dir, 'D-1999-01-01-T999')).toBeNull();
    const problems: Array<{ file: string }> = [];
    expect(loadTask(dir, 'T-012', undefined, problems)!.path).toBe(taskPath(dir, 'T-012')); // the broken copy is left out
    expect(problems.map((p) => p.file)).toEqual([taskPath(wt3, 'T-012')]);

    // the same text under the same name is parsed once (T-208): each copy keeps its own path; a renamed file — its own error
    const wtCopy = loadTasks(dir).tasks.find((t) => t.id === 'T-020')!;
    expect(wtCopy.path).toBe(taskPath(wt20, 'T-020'));
    expect(loadTask(dir, 'T-021')!.path).toBe(taskPath(dir, 'T-021'));
    fs.copyFileSync(taskPath(dir, 'T-021'), taskPath(wt3, 'T-077'));
    const renamed = loadTasks(dir).problems.find((p) => p.file === taskPath(wt3, 'T-077'));
    expect(renamed?.message).toContain('id T-021 не совпадает с именем файла T-077.md');
    fs.rmSync(taskPath(wt3, 'T-077'));

    // the cost: a stat of this card's file per checkout (and of each worktree folder), not one per card of every checkout
    const stat = vi.spyOn(fs, 'statSync');
    try {
      stat.mockClear();
      loadTask(dir, 'T-030');
      loadRecord(dir, 'D-2026-10-20-T030');
      expect(stat.mock.calls.length).toBeLessThanOrEqual(2 * (1 + wts.length) + 2 * wts.length);
      stat.mockClear();
      loadTasks(dir);
      expect(stat.mock.calls.length).toBeGreaterThan(150); // the whole overlay, for comparison
    } finally {
      stat.mockRestore();
    }
  });
});

describe('parsers', () => {
  it('extractTaskId handles json shapes and plain text', () => {
    expect(extractTaskId('{"id":"T-004","task":{"id":"T-004"}}')).toBe('T-004');
    expect(extractTaskId('{"task":{"id":"T-005"}}')).toBe('T-005');
    expect(extractTaskId('{"task":"T-006"}')).toBe('T-006');
    expect(extractTaskId('создана задача T-007\n')).toBe('T-007');
    expect(extractTaskId('', 'ошибка')).toBeNull();
  });

  it('parseHookIngest validates', () => {
    expect(parseHookIngest(null)).toMatchObject({ ok: false });
    expect(parseHookIngest({ event: 'nope', session_id: 'x' })).toMatchObject({ ok: false });
    expect(parseHookIngest({ event: 'stop', session_id: '' })).toMatchObject({ ok: false });
    expect(parseHookIngest({ event: 'stop', session_id: 'abc', task: 'bad' })).toMatchObject({ ok: false });
    // a state this server does not know is dropped, not refused (a newer `qed hook` before the server restart)
    expect(parseHookIngest({ event: 'stop', session_id: 'abc', state: 'flying' })).toEqual({ ok: true, value: { event: 'stop', session_id: 'abc', task: null, cwd: '', payload: {} } });
    const ok = parseHookIngest({ event: 'stop', session_id: 'abc', task: 'T-001', cwd: 'C:\\r', payload: { a: 1 }, state: 'waiting', last_message: 'm' });
    expect(ok).toEqual({ ok: true, value: { event: 'stop', session_id: 'abc', task: 'T-001', cwd: 'C:\\r', payload: { a: 1 }, state: 'waiting', last_message: 'm' } });
    expect(parseHookIngest({ event: 'stop', session_id: 'abc' })).toMatchObject({ ok: true, value: { task: null, cwd: '', payload: {} } });
    // qed_session (QED_SESSION of the pty) is passed through; junk is dropped silently
    expect(parseHookIngest({ event: 'stop', session_id: 'abc', qed_session: 'owner-1' })).toMatchObject({ ok: true, value: { qed_session: 'owner-1' } });
    expect((parseHookIngest({ event: 'stop', session_id: 'abc', qed_session: 'bad/id' }) as { ok: true; value: HookIngest }).value.qed_session).toBeUndefined();
    // last_ask is passed through, '' included (it clears the previous question); a non-string is dropped
    expect(parseHookIngest({ event: 'stop', session_id: 'abc', last_ask: 'Тебе: какой TTL?' })).toMatchObject({ ok: true, value: { last_ask: 'Тебе: какой TTL?' } });
    expect(parseHookIngest({ event: 'user-prompt-submit', session_id: 'abc', last_ask: '' })).toMatchObject({ ok: true, value: { last_ask: '' } });
    expect('last_ask' in (parseHookIngest({ event: 'stop', session_id: 'abc', last_ask: 7 }) as { ok: true; value: HookIngest }).value).toBe(false);
    // refusals are Russian, field names only where the sender needs them
    expect(parseHookIngest({ event: 'nope', session_id: 'x' })).toEqual({ ok: false, error: 'событие: ожидалось одно из session-start|user-prompt-submit|stop|stop-failure|notification|session-end' });
    expect(parseHookIngest({ event: 'stop', session_id: 'abc', task: 'bad' })).toEqual({ ok: false, error: 'номер задачи «bad» не вида T-001' });
  });

  it('ws validate rejects malformed client messages', () => {
    expect(typeof validate('x')).toBe('string');
    expect(typeof validate({ type: 'attach' })).toBe('string');
    expect(typeof validate({ type: 'fly', session: 's' })).toBe('string');
    expect(typeof validate({ type: 'input', session: 's', data: 1 })).toBe('string');
    expect(typeof validate({ type: 'resize', session: 's', cols: 1, rows: 10 })).toBe('string');
    expect(validate({ type: 'resize', session: 's', cols: '80', rows: 24 })).toEqual({ type: 'resize', session: 's', cols: 80, rows: 24 });
    expect(validate({ type: 'input', session: 's', data: 'ls\r' })).toEqual({ type: 'input', session: 's', data: 'ls\r' });
  });
});
