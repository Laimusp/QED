/**
 * Rows of Claude Code's agents panel on the server (SPEC §«Сессии, обработчики, живое состояние»): the silence timer of `AgentRows` and the body of
 * `POST /hook/agents` (`parseAgentsIngest`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENTS_SILENCE_MS } from '../shared/api.js';
import { AgentRows } from './agents.js';
import { MAX_AGENT_ROWS, parseAgentsIngest } from './hooks.js';

describe('AgentRows: Claude Code tells the panel every 5 s and never an empty one', () => {
  let changes: Array<[string, number]>;
  let rows: AgentRows;
  beforeEach(() => {
    vi.useFakeTimers();
    changes = [];
    rows = new AgentRows((id, n) => changes.push([id, n]));
  });
  afterEach(() => {
    rows.stop();
    vi.useRealTimers();
  });

  it('a change of the number is heard once; the same number every 5 s keeps it without a word', () => {
    rows.report('a', 1);
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(5_000);
      rows.report('a', 1);
    }
    expect(changes).toEqual([['a', 1]]);
    expect(rows.get('a')).toBe(1);
    rows.report('a', 2);
    expect(changes).toEqual([
      ['a', 1],
      ['a', 2],
    ]);
  });

  it('silence longer than AGENTS_SILENCE_MS → none; a word in time restarts the wait', () => {
    expect(AGENTS_SILENCE_MS).toBe(7_000);
    rows.report('a', 3);
    vi.advanceTimersByTime(AGENTS_SILENCE_MS - 1);
    rows.report('a', 3);
    vi.advanceTimersByTime(AGENTS_SILENCE_MS - 1);
    expect(rows.get('a')).toBe(3);
    vi.advanceTimersByTime(1);
    expect(rows.get('a')).toBe(0);
    expect(changes).toEqual([
      ['a', 3],
      ['a', 0],
    ]);
    // the panel comes back
    rows.report('a', 1);
    expect(changes.at(-1)).toEqual(['a', 1]);
  });

  it('0 rows is none at once, without a timer; sessions are counted apart', () => {
    rows.report('a', 2);
    rows.report('b', 1);
    rows.report('a', 0);
    expect(rows.get('a')).toBe(0);
    expect(rows.get('b')).toBe(1);
    vi.advanceTimersByTime(AGENTS_SILENCE_MS * 2);
    expect(changes).toEqual([
      ['a', 2],
      ['b', 1],
      ['a', 0],
      ['b', 0],
    ]);
    // 0 for a session with none tells nothing
    rows.report('c', 0);
    expect(changes).toHaveLength(4);
  });

  it('forget: the rows and the timer go silently (an ended session); stop: no timer fires after it', () => {
    rows.report('a', 2);
    rows.forget('a');
    expect(rows.get('a')).toBe(0);
    rows.report('b', 1);
    rows.stop();
    vi.advanceTimersByTime(AGENTS_SILENCE_MS * 2);
    expect(changes).toEqual([
      ['a', 2],
      ['b', 1],
    ]);
  });
});

describe('parseAgentsIngest (POST /hook/agents)', () => {
  it('takes the rows and the ids of the session, drops odd ids', () => {
    expect(parseAgentsIngest({ session_id: 'abc-1', qed_session: 'q_2', rows: 2 })).toEqual({ ok: true, value: { session_id: 'abc-1', qed_session: 'q_2', rows: 2 } });
    expect(parseAgentsIngest({ qed_session: 'q', rows: 0 })).toEqual({ ok: true, value: { qed_session: 'q', rows: 0 } });
    expect(parseAgentsIngest({ session_id: 'abc', qed_session: '../x', rows: 1 })).toEqual({ ok: true, value: { session_id: 'abc', rows: 1 } });
    expect(parseAgentsIngest({ session_id: 'abc', rows: MAX_AGENT_ROWS }).ok).toBe(true);
  });

  it('refuses a body without rows, without an id, with a number that is not a count', () => {
    for (const body of [null, 5, 'x', [], {}, { rows: 1 }, { session_id: 'a/b', rows: 1 }, { session_id: 'a' }, { session_id: 'a', rows: '1' }, { session_id: 'a', rows: -1 }, { session_id: 'a', rows: 0.5 }, { session_id: 'a', rows: MAX_AGENT_ROWS + 1 }])
      expect(parseAgentsIngest(body).ok, JSON.stringify(body)).toBe(false);
  });
});
