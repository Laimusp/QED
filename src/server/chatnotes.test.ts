import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionFile } from '../shared/schema.js';
import { chatNotesPath, ensureLayout, sessionPath } from '../shared/store.js';
import { journalFile } from './chat/paths.js';
import { ChatNotesQueue, NOTES_RETRY_MS, NOTES_TRIES_MAX, NOTES_WINDOW_MS, type NotesReport, chatsOwingNotes, owesNotes, parseReport } from './chatnotes.js';
import type { Runner } from './runner.js';

const NOW = Date.parse('2026-11-03T18:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const ID = ['0a1b2c3d-1111-4111-8111-000000000001', '0a1b2c3d-1111-4111-8111-000000000002', '0a1b2c3d-1111-4111-8111-000000000003', '0a1b2c3d-1111-4111-8111-000000000004'];

function chat(id: string, patch: Partial<SessionFile> = {}): SessionFile {
  return { session_id: id, task: null, state: 'ended', started: ago(3600_000), updated: ago(60_000), ended: ago(60_000), cwd: '', ...patch };
}

describe('which chat owes its conclusions', () => {
  it('ended without a task in the last day, with a journal; the state missing, owing a write, or behind the journal; tries spaced, capped', () => {
    const s = chat(ID[0]);
    expect(owesNotes(s, null, 100, NOW)).toBe(true);
    expect(owesNotes({ ...s, task: 'T-001' }, null, 100, NOW)).toBe(false);
    expect(owesNotes({ ...s, state: 'waiting' }, null, 100, NOW)).toBe(false);
    expect(owesNotes({ ...s, state: 'crashed' }, null, 100, NOW)).toBe(true);
    expect(owesNotes({ ...s, ended: ago(NOTES_WINDOW_MS + 1) }, null, 100, NOW)).toBe(false);
    expect(owesNotes(s, null, null, NOW)).toBe(false);
    expect(owesNotes(s, null, 0, NOW)).toBe(false);
    const st = { upto: 100, pending: [], tries: 0, at: ago(60_000) };
    expect(owesNotes(s, st, 100, NOW)).toBe(false);
    expect(owesNotes(s, st, 150, NOW)).toBe(true);
    expect(owesNotes(s, { ...st, pending: [{ root: 'x', fresh: false, entries: [] }] }, 100, NOW)).toBe(true);
    expect(owesNotes(s, { ...st, tries: 1, at: ago(NOTES_RETRY_MS - 1) }, 150, NOW)).toBe(false);
    expect(owesNotes(s, { ...st, tries: 1, at: ago(NOTES_RETRY_MS + 1) }, 150, NOW)).toBe(true);
    expect(owesNotes(s, { ...st, tries: 2, at: ago(NOTES_RETRY_MS + 1) }, 150, NOW)).toBe(false);
    expect(owesNotes(s, { ...st, tries: NOTES_TRIES_MAX, at: ago(NOTES_WINDOW_MS) }, 150, NOW)).toBe(false);
  });

  it('read from the project: session files, journals in the Claude folder, state files; live ones and task sessions left out; oldest first', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-notes-'));
    const root = path.join(home, 'proj');
    fs.mkdirSync(root);
    ensureLayout(root);
    const env = { QED_CLAUDE_HOME: path.join(home, 'claude') };
    const put = (s: SessionFile, journal = 'x\n') => {
      fs.writeFileSync(sessionPath(root, s.session_id), JSON.stringify({ ...s, cwd: root }));
      if (journal) {
        const j = journalFile(root, s.session_id, env);
        fs.mkdirSync(path.dirname(j), { recursive: true });
        fs.writeFileSync(j, journal);
      }
    };
    put(chat(ID[0], { ended: ago(120_000) }));
    put(chat(ID[1], { ended: ago(240_000) }));
    put(chat(ID[2], { task: 'T-001' }));
    put(chat(ID[3]), '');
    fs.mkdirSync(path.dirname(chatNotesPath(root, ID[0])), { recursive: true });
    fs.writeFileSync(chatNotesPath(root, ID[0]), JSON.stringify({ upto: 2, pending: [], tries: 0, at: ago(1000) }));
    expect(chatsOwingNotes(root, { now: NOW, live: () => false, env })).toEqual([{ root, session: ID[1], journal: journalFile(root, ID[1], env) }]);
    fs.appendFileSync(journalFile(root, ID[0], env), 'more\n');
    expect(chatsOwingNotes(root, { now: NOW, live: () => false, env }).map((c) => c.session)).toEqual([ID[1], ID[0]]);
    expect(chatsOwingNotes(root, { now: NOW, live: (id) => id === ID[1], env }).map((c) => c.session)).toEqual([ID[0]]);
  });
});

describe('which chat on Codex owes its conclusions (T-234)', () => {
  const THREAD = 'dddddddd-0000-4000-8000-000000500001';

  it('its journal is the rollout of its thread; no thread or no file — none; a state of another file is behind', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-notes-codex-'));
    const root = path.join(home, 'proj');
    fs.mkdirSync(root);
    ensureLayout(root);
    const env = { QED_CLAUDE_HOME: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex') };
    const day = path.join(home, 'codex', 'sessions', '2026', '11', '18');
    fs.mkdirSync(day, { recursive: true });
    const rollout = path.join(day, `rollout-2026-11-18T09-04-44-${THREAD}.jsonl`);
    fs.writeFileSync(rollout, '{"type":"session_meta","payload":{}}\n');
    const put = (s: SessionFile) => fs.writeFileSync(sessionPath(root, s.session_id), JSON.stringify({ ...s, cwd: root }));
    put(chat(ID[0], { agent: 'codex', codex_thread: THREAD }));
    put(chat(ID[1], { agent: 'codex' }));
    put(chat(ID[2], { agent: 'codex', codex_thread: '01a1ed99-0000-7000-8000-000000000001' }));
    // a Claude journal under the session's id does not count for a chat on Codex
    const j = journalFile(root, ID[1], env);
    fs.mkdirSync(path.dirname(j), { recursive: true });
    fs.writeFileSync(j, 'x\n');
    expect(chatsOwingNotes(root, { now: NOW, live: () => false, env })).toEqual([{ root, session: ID[0], journal: rollout }]);

    const size = fs.statSync(rollout).size;
    const state = (o: Record<string, unknown>) => {
      fs.mkdirSync(path.dirname(chatNotesPath(root, ID[0])), { recursive: true });
      fs.writeFileSync(chatNotesPath(root, ID[0]), JSON.stringify({ pending: [], tries: 0, at: ago(1000), ...o }));
    };
    state({ upto: size, journal: rollout });
    expect(chatsOwingNotes(root, { now: NOW, live: () => false, env })).toEqual([]);
    // the chat went on in another thread: the bytes counted were of the old file
    state({ upto: size * 10, journal: path.join(day, 'rollout-old.jsonl') });
    expect(chatsOwingNotes(root, { now: NOW, live: () => false, env }).map((c) => c.session)).toEqual([ID[0]]);
    // a state from before the field: the bytes are of this file
    state({ upto: size });
    expect(chatsOwingNotes(root, { now: NOW, live: () => false, env })).toEqual([]);
    expect(owesNotes(chat(ID[0]), { upto: 10, pending: [], tries: 0, at: ago(1000), journal: 'C:\\a.jsonl' }, 10, NOW, 'C:\\b.jsonl')).toBe(true);
    expect(owesNotes(chat(ID[0]), { upto: 10, pending: [], tries: 0, at: ago(1000), journal: 'C:\\a.jsonl' }, 10, NOW, 'C:\\a.jsonl')).toBe(false);
  });
});

describe('the report of a run', () => {
  const c = { root: 'C:\\p\\market', session: ID[0], journal: 'j' };
  it('lines written per project; an owed write or a refusal is an error; no JSON — null', () => {
    const ok = JSON.stringify({ ok: true, title: 'Товар', saved: [{ root: 'C:\\p\\market', name: 'market', lines: ['a', 'b'] }], pending: [] });
    expect(parseReport(c, `шум\n${ok}\n`)).toEqual({ root: c.root, session: ID[0], title: 'Товар', saved: [{ root: 'C:\\p\\market', name: 'market', lines: ['a', 'b'] }] });
    expect(parseReport(c, JSON.stringify({ ok: true, title: '', saved: [], pending: [{ name: 'inventory', error: 'идёт слияние' }] }))?.error).toBe('не записано — inventory: идёт слияние');
    expect(parseReport(c, JSON.stringify({ ok: false, error: 'уже выписывает другой запуск' }))?.error).toBe('уже выписывает другой запуск');
    expect(parseReport(c, 'Error: boom')).toBeNull();
  });
});

describe('the queue', () => {
  function setup(answer: (args: string[]) => { code: number; stdout: string; stderr: string }) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-notes-'));
    const root = path.join(home, 'proj');
    fs.mkdirSync(root);
    ensureLayout(root);
    const env = { QED_CLAUDE_HOME: path.join(home, 'claude') };
    const s = chat(ID[0], { cwd: root, ended: new Date().toISOString() });
    fs.writeFileSync(sessionPath(root, ID[0]), JSON.stringify(s));
    const j = journalFile(root, ID[0], env);
    fs.mkdirSync(path.dirname(j), { recursive: true });
    fs.writeFileSync(j, 'x\n');
    const calls: string[][] = [];
    const runner: Runner = {
      run: async (args) => {
        calls.push(args);
        return answer(args);
      },
    };
    const told: NotesReport[] = [];
    const logs: string[] = [];
    const q = new ChatNotesQueue({ runner, roots: () => [root, root, path.join(home, 'gone')], live: () => false, log: (l) => logs.push(l), told: (r) => told.push(r), env });
    return { root, q, calls, told, logs, j };
  }

  it('runs qed chat-notes for each chat that owes it, once per project; tells what was written', async () => {
    const { root, q, calls, told, j } = setup(() => ({ code: 0, stdout: JSON.stringify({ ok: true, title: 'Товар', saved: [{ root, name: 'proj', lines: ['a'] }], pending: [] }) + '\n', stderr: '' }));
    q.start(60_000, 60_000);
    try {
      await q.sweep();
    } finally {
      q.stop();
    }
    expect(calls).toEqual([['chat-notes', ID[0], '--repo', root, '--journal', j, '--json']]);
    expect(told).toEqual([{ root, session: ID[0], title: 'Товар', saved: [{ root, name: 'proj', lines: ['a'] }] }]);
  });

  it('nothing before start; a failure with no state file counted here: three tries, the last one final, then no more', async () => {
    const { q, calls, told } = setup(() => ({ code: 2, stdout: '', stderr: 'Error: config.yaml не читается' }));
    q.soon(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(0);
    q.start(60_000, 60_000);
    try {
      for (let i = 0; i < NOTES_TRIES_MAX + 1; i++) await q.sweep();
    } finally {
      q.stop();
    }
    expect(calls).toHaveLength(NOTES_TRIES_MAX);
    expect(told.map((t) => t.final)).toEqual([false, false, true]);
    expect(told[0].error).toMatch(/config\.yaml не читается/);
  });

  it('a queue not started runs nothing (an App of a test)', async () => {
    const { q, calls } = setup(() => ({ code: 0, stdout: '{"ok":true,"saved":[],"pending":[]}', stderr: '' }));
    await q.sweep(); // not started: the pass does nothing
    expect(calls).toHaveLength(0);
  });
});

describe('which chat on Antigravity owes its conclusions (T-253)', () => {
  const CONV = 'dddddddd-0000-4000-8000-000000500074';

  it('its journal is agy’s transcript of its conversation in the main sessions’ profile; no conversation or no file — none', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-notes-agy-'));
    const root = path.join(home, 'proj');
    fs.mkdirSync(root);
    ensureLayout(root);
    const env = { QED_CLAUDE_HOME: path.join(home, 'claude'), QED_HOME: path.join(home, 'qed') };
    const transcript = path.join(home, 'qed', 'agy-main', '.gemini', 'antigravity-cli', 'brain', CONV, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","content":"<USER_REQUEST>\nпривет\n</USER_REQUEST>"}\n');
    const put = (s: SessionFile) => fs.writeFileSync(sessionPath(root, s.session_id), JSON.stringify({ ...s, cwd: root }));
    put(chat(ID[0], { agent: 'antigravity', agy_session: CONV }));
    put(chat(ID[1], { agent: 'antigravity' }));
    put(chat(ID[2], { agent: 'antigravity', agy_session: '00000000-0000-4000-8000-000000000000' }));
    put(chat(ID[3], { agent: 'antigravity', agy_session: '../../etc' }));
    expect(chatsOwingNotes(root, { now: NOW, live: () => false, env })).toEqual([{ root, session: ID[0], journal: transcript }]);
    fs.mkdirSync(path.dirname(chatNotesPath(root, ID[0])), { recursive: true });
    fs.writeFileSync(chatNotesPath(root, ID[0]), JSON.stringify({ upto: fs.statSync(transcript).size, journal: transcript, pending: [], tries: 0, at: ago(1000) }));
    expect(chatsOwingNotes(root, { now: NOW, live: () => false, env })).toEqual([]);
  });
});
