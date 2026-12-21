import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CODEX_REWOUND_DIR,
  RolloutCutStateError,
  applyRolloutCut,
  findCodexDb,
  hasPerPromptDeveloperBeforeTurn,
  hasSignificantTailInTurn,
  loadRolloutChain,
  planRolloutCut,
  readThreadRolloutPath,
  rolloutKeyOf,
  rolloutToHistory,
  stripWinExtended,
  uuidv7,
} from './rolloutcut.js';

const TID = 'dddddddd-0000-4000-8000-000000500076';

function makeLine(ordinal: number | null, type: string, payload: Record<string, unknown>): string {
  return JSON.stringify({
    timestamp: '2026-12-18T12:00:00.000Z',
    ...(ordinal !== null ? { ordinal } : {}),
    type,
    payload,
  });
}

function makeStateDb(home: string, threadId: string, rolloutPath: string, historyMode = 'paginated'): string {
  const dbPath = path.join(home, 'state_5.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER,
      history_mode TEXT NOT NULL DEFAULT 'paginated'
    );
  `);
  db.prepare('INSERT INTO threads (id, rollout_path, updated_at, updated_at_ms, history_mode) VALUES (?, ?, ?, ?, ?)').run(threadId, rolloutPath, 100, 100_000, historyMode);
  db.close();
  return dbPath;
}

function makeHistoryDb(home: string, key: string): string {
  const dbPath = path.join(home, 'thread_history_1.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE thread_turns (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL);
    CREATE TABLE thread_items (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT NOT NULL);
    CREATE TABLE thread_history_projection_state (thread_id TEXT PRIMARY KEY, next_rollout_byte_offset INTEGER NOT NULL, next_rollout_ordinal INTEGER NOT NULL);
  `);
  db.prepare('INSERT INTO thread_turns VALUES (?, ?)').run(key, 't1');
  db.prepare('INSERT INTO thread_items VALUES (?, ?, ?)').run(key, 't1', 'i1');
  db.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?, ?)').run(key, 9999, 50);
  db.close();
  return dbPath;
}

describe('Codex rolloutcut (T-326)', () => {
  let home: string;
  let dayDir: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-rc-'));
    dayDir = path.join(home, 'sessions', '2026', '12', '18');
    fs.mkdirSync(dayDir, { recursive: true });
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('helpers: rolloutKeyOf, uuidv7, findCodexDb, stripWinExtended', () => {
    const b = 'dddddddd-0000-4000-8000-000000500077';
    expect(rolloutKeyOf(`C:\\x\\rollout-2026-12-18T12-00-00-${TID}.jsonl`)).toBe(TID);
    expect(rolloutKeyOf(`C:\\x\\rollout-2026-12-18T12-00-00-${TID}_${b}.jsonl`)).toBe(b);
    expect(rolloutKeyOf('not-a-rollout.txt')).toBeNull();
    const id = uuidv7(1797585600000);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    fs.writeFileSync(path.join(home, 'state_4.sqlite'), '');
    fs.writeFileSync(path.join(home, 'state_5.sqlite'), '');
    expect(findCodexDb(home, 'state')).toBe(path.join(home, 'state_5.sqlite'));
    if (process.platform === 'win32') expect(stripWinExtended('\\\\?\\C:\\a\\b')).toBe('C:\\a\\b');
  });

  it('plans mid-turn cuts across text, tool, multi-file fileChange, plan, question, steer, and in-turn compaction while keeping tool call/output pairing', () => {
    const file = path.join(dayDir, `rollout-2026-12-18T12-00-00-${TID}.jsonl`);
    const rows = [
      makeLine(0, 'session_meta', { id: TID, history_mode: 'paginated', cwd: 'C:\\proj' }),
      // Turn 1: ALPHA
      makeLine(1, 'event_msg', { type: 'task_started', turn_id: 't1' }),
      makeLine(2, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ALPHA' }] }),
      makeLine(3, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'ALPHA' }] } }),
      makeLine(4, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm1', text: 'OK ALPHA' } }),
      makeLine(5, 'response_item', { type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: 'OK ALPHA' }] }),
      makeLine(6, 'event_msg', { type: 'task_complete', turn_id: 't1', last_agent_message: 'OK ALPHA' }),
      // Turn 2: edit a.txt -> question -> parallel calls -> steer -> plan -> in-turn compaction -> edit b.txt -> final GAMMA
      makeLine(7, 'event_msg', { type: 'task_started', turn_id: 't2' }),
      makeLine(8, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'do steps' }] }),
      makeLine(9, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'UserMessage', id: 'u2', content: [{ type: 'text', text: 'do steps' }] } }),
      // Edit a.txt (custom_tool_call exec -> FileChange -> custom_tool_call_output)
      makeLine(10, 'response_item', { type: 'custom_tool_call', id: 'ctc1', call_id: 'call_fc1', name: 'exec', input: 'apply_patch a.txt' }),
      makeLine(11, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'FileChange', id: 'fc1', status: 'completed', changes: { 'C:\\proj\\a.txt': { type: 'add', content: 'ONE\n' } } } }),
      makeLine(12, 'response_item', { type: 'custom_tool_call_output', id: 'ctco1', call_id: 'call_fc1', output: 'ok' }),
      // Answered question (request_user_input)
      makeLine(13, 'response_item', { type: 'function_call', id: 'fc_q1', call_id: 'q1', name: 'request_user_input', arguments: '{}' }),
      makeLine(14, 'response_item', { type: 'function_call_output', id: 'fco_q1', call_id: 'q1', output: '{"answers":{"c":{"answers":["yes"]}}}' }),
      // Streaming parallel function_calls: cmd1 + cmd2, outputs flushed together at 19 & 20
      makeLine(15, 'response_item', { type: 'function_call', id: 'fc_c1', call_id: 'cmd1', name: 'exec_command', arguments: '{}' }),
      makeLine(16, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'CommandExecution', id: 'cmd1', status: 'completed' } }),
      makeLine(17, 'response_item', { type: 'function_call', id: 'fc_c2', call_id: 'cmd2', name: 'exec_command', arguments: '{}' }),
      makeLine(18, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'CommandExecution', id: 'cmd2', status: 'completed' } }),
      makeLine(19, 'response_item', { type: 'function_call_output', id: 'fco_c1', call_id: 'cmd1', output: 'out1' }),
      makeLine(20, 'response_item', { type: 'function_call_output', id: 'fco_c2', call_id: 'cmd2', output: 'out2' }),
      // QED developer hook injected right before steer + metadata + steer user message
      makeLine(21, 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'QED steer hook' }] }),
      makeLine(22, 'event_msg', { type: 'token_count' }),
      makeLine(23, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'steer ZEBRA' }] }),
      makeLine(24, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'UserMessage', id: 'u2_steer', content: [{ type: 'text', text: 'steer ZEBRA' }] } }),
      // Plan item
      makeLine(25, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'Plan', id: 'plan1', text: '1. Step' } }),
      makeLine(26, 'response_item', { type: 'message', id: 'plan1', role: 'assistant', content: [{ type: 'output_text', text: '1. Step' }] }),
      // In-turn auto-compaction
      makeLine(27, 'compacted', { message: 'summary', replacement_history: [] }),
      makeLine(28, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'ContextCompaction', id: 'cmp1' } }),
      // Edit b.txt + final GAMMA
      makeLine(29, 'response_item', { type: 'custom_tool_call', id: 'ctc2', call_id: 'call_fc2', name: 'exec', input: 'apply_patch b.txt' }),
      makeLine(30, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'FileChange', id: 'fc2', status: 'completed', changes: { 'C:\\proj\\b.txt': { type: 'add', content: 'TWO\n' } } } }),
      makeLine(31, 'response_item', { type: 'custom_tool_call_output', id: 'ctco2', call_id: 'call_fc2', output: 'ok' }),
      makeLine(32, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'AgentMessage', id: 'm2_end', text: 'GAMMA' } }),
      makeLine(33, 'response_item', { type: 'message', id: 'm2_end', role: 'assistant', content: [{ type: 'output_text', text: 'GAMMA' }] }),
      makeLine(34, 'event_msg', { type: 'task_complete', turn_id: 't2', last_agent_message: 'GAMMA' }),
    ];
    fs.writeFileSync(file, `${rows.join('\n')}\n`, 'utf8');
    const chain = loadRolloutChain(file, home);
    expect(chain.paginated).toBe(true);
    expect(chain.lines).toHaveLength(35);

    // 1) Through AgentMessage m1 (includes paired response_item at line 5; needsTaskComplete true since task_complete is line 6)
    const pM1 = planRolloutCut(chain, { mode: 'through-item', turnId: 't1', itemId: 'm1' })!;
    expect(pM1.cutIdx).toBe(5);
    expect(pM1.needsTaskComplete).toBe(true);
    expect(pM1.lastAgentMessage).toBe('OK ALPHA');
    expect(pM1.keptItemIds.has('m1')).toBe(true);
    expect(pM1.droppedItemIds.has('u2')).toBe(true);

    // 2) Through multi-file FileChange row id `fc1:0` → resolves to `fc1`, extends to `custom_tool_call_output` at line 12!
    const pFc1 = planRolloutCut(chain, { mode: 'through-item', turnId: 't2', itemId: 'fc1:0' })!;
    expect(pFc1.cutIdx).toBe(12);
    expect(pFc1.keptItemIds.has('fc1')).toBe(true);
    expect(pFc1.droppedItemIds.has('fc2')).toBe(true);
    expect(pFc1.droppedRolloutChanges('C:\\proj').map((c) => path.basename(c.path))).toEqual(['b.txt']);

    // 3) Through answered question `q1` → extends to `function_call_output` at line 14!
    const pQ1 = planRolloutCut(chain, { mode: 'through-item', turnId: 't2', itemId: 'q1' })!;
    expect(pQ1.cutIdx).toBe(14);
    expect(pQ1.keptItemIds.has('q1')).toBe(true);
    expect(pQ1.droppedItemIds.has('cmd1')).toBe(true);

    // 4) Through parallel call `cmd1` → extends through BOTH outputs (line 20) so neither cmd1 nor cmd2 is orphaned!
    const pCmd1 = planRolloutCut(chain, { mode: 'through-item', turnId: 't2', itemId: 'cmd1' })!;
    expect(pCmd1.cutIdx).toBe(20);
    expect(pCmd1.keptItemIds.has('cmd1')).toBe(true);
    expect(pCmd1.keptItemIds.has('cmd2')).toBe(true);
    expect(pCmd1.droppedItemIds.has('u2_steer')).toBe(true);

    // 5) Before steer `u2_steer` → cuts BEFORE injected developer note (line 21), keeping through line 20!
    const pSteer = planRolloutCut(chain, { mode: 'before-user', turnId: 't2', itemId: 'u2_steer' })!;
    expect(pSteer.cutIdx).toBe(20);
    expect(pSteer.needsTaskComplete).toBe(true);
    expect(pSteer.keptItemIds.has('fc1')).toBe(true);
    expect(pSteer.droppedItemIds.has('u2_steer')).toBe(true);
    expect(pSteer.droppedItemIds.has('fc2')).toBe(true);

    // 6) Through `plan1` (BEFORE in-turn compaction at line 27!) → includes line 26, drops `compacted` + `cmp1` + `fc2`!
    const pPlan = planRolloutCut(chain, { mode: 'through-item', turnId: 't2', itemId: 'plan1' })!;
    expect(pPlan.cutIdx).toBe(26);
    expect(pPlan.keptItemIds.has('plan1')).toBe(true);
    expect(pPlan.droppedItemIds.has('cmp1')).toBe(true);
    expect(pPlan.droppedItemIds.has('fc2')).toBe(true);

    // 7) Before first user message `u1` → empty conversation!
    const pEmpty = planRolloutCut(chain, { mode: 'before-user', turnId: 't1', itemId: 'u1' })!;
    expect(pEmpty.toEmpty).toBe(true);
    expect(pEmpty.cutIdx).toBe(-1);
  });

  it('paginated applyRolloutCut writes immutable history_base branch, updates state_5.sqlite, chains across depths, and restores cleanly', async () => {
    const rootFile = path.join(dayDir, `rollout-2026-12-18T12-00-00-${TID}.jsonl`);
    const rootRows = [
      makeLine(0, 'session_meta', { id: TID, history_mode: 'paginated', cwd: 'C:\\proj', context_window: { window_id: 'w0' } }),
      makeLine(1, 'event_msg', { type: 'task_started', turn_id: 't1' }),
      makeLine(2, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'u1' } }),
      makeLine(3, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm1', text: 'first' } }),
      makeLine(4, 'response_item', { type: 'message', id: 'm1', role: 'assistant' }),
      makeLine(5, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm2', text: 'second' } }),
      makeLine(6, 'response_item', { type: 'message', id: 'm2', role: 'assistant' }),
      makeLine(7, 'event_msg', { type: 'task_complete', turn_id: 't1', last_agent_message: 'second' }),
    ];
    const origRoot = `${rootRows.join('\n')}\n`;
    fs.writeFileSync(rootFile, origRoot, 'utf8');
    const stateDb = makeStateDb(home, TID, rootFile, 'paginated');

    const chain1 = loadRolloutChain(rootFile, home);
    const plan1 = planRolloutCut(chain1, { mode: 'through-item', turnId: 't1', itemId: 'm1' })!;
    const applied1 = await applyRolloutCut(home, TID, chain1, plan1, 1797585600000);
    expect(applied1.branchPath).toBeTruthy();
    expect(applied1.backupPath).toBeNull();
    // Parent rollout is completely untouched!
    expect(fs.readFileSync(rootFile, 'utf8')).toBe(origRoot);
    // state_5.sqlite points to the new branch file!
    expect(readThreadRolloutPath(home, TID)).toBe(applied1.branchPath);

    const b1Lines = fs.readFileSync(applied1.branchPath!, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(b1Lines).toHaveLength(2);
    expect(b1Lines[0]).toMatchObject({
      ordinal: 5,
      type: 'session_meta',
      payload: {
        id: TID,
        history_base: {
          thread_id: TID,
          end_ordinal_exclusive: 5,
          end_byte_offset: chain1.lines[4].endByte,
        },
      },
    });
    expect(b1Lines[1]).toMatchObject({
      ordinal: 6,
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'first' },
    });

    // Append a new turn to branch 1, then cut mid-turn inside branch 1 (depth-2 chain!)
    const extra = [
      makeLine(7, 'event_msg', { type: 'task_started', turn_id: 't2' }),
      makeLine(8, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'UserMessage', id: 'u2' } }),
      makeLine(9, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'AgentMessage', id: 'm3', text: 'third' } }),
      makeLine(10, 'response_item', { type: 'message', id: 'm3', role: 'assistant' }),
      makeLine(11, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'AgentMessage', id: 'm4', text: 'fourth' } }),
      makeLine(12, 'event_msg', { type: 'task_complete', turn_id: 't2' }),
    ];
    fs.appendFileSync(applied1.branchPath!, `${extra.join('\n')}\n`, 'utf8');

    const chain2 = loadRolloutChain(applied1.branchPath!, home);
    expect(chain2.segments).toHaveLength(2);
    expect(chain2.lines.map((l) => l.itemId).filter(Boolean)).toEqual(['u1', 'm1', 'u2', 'm3', 'm4']);
    const plan2 = planRolloutCut(chain2, { mode: 'through-item', turnId: 't2', itemId: 'm3' })!;
    const applied2 = await applyRolloutCut(home, TID, chain2, plan2, 1797585605000);
    const b2Meta = JSON.parse(fs.readFileSync(applied2.branchPath!, 'utf8').split('\n')[0]);
    expect(b2Meta.payload.history_base.thread_id).toBe(rolloutKeyOf(applied1.branchPath!));
    expect(b2Meta.payload.history_base.end_ordinal_exclusive).toBe(11);

    // Restore branch 2 → state_5.sqlite reverts to branch 1 and branch 2 file is removed!
    await applied2.restore();
    expect(fs.existsSync(applied2.branchPath!)).toBe(false);
    expect(readThreadRolloutPath(home, TID)).toBe(applied1.branchPath);

    // Restore branch 1 → state_5.sqlite reverts to rootFile!
    await applied1.restore();
    expect(fs.existsSync(applied1.branchPath!)).toBe(false);
    const db = new DatabaseSync(stateDb, { readOnly: true });
    expect((db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(TID) as { rollout_path: string }).rollout_path).toBe(rootFile);
    db.close();
  });

  it('legacy applyRolloutCut writes backup outside sessions/, atomically replaces rollout, clears thread_history_1.sqlite, and restores cleanly', async () => {
    const legacyFile = path.join(dayDir, `rollout-2026-12-18T12-00-00-${TID}.jsonl`);
    const rows = [
      makeLine(null, 'session_meta', { id: TID, history_mode: 'legacy', cwd: 'C:\\proj' }),
      makeLine(null, 'event_msg', { type: 'task_started', turn_id: 't1' }),
      makeLine(null, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'u1' } }),
      makeLine(null, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm1', text: 'kept' } }),
      makeLine(null, 'response_item', { type: 'message', id: 'm1', role: 'assistant' }),
      makeLine(null, 'compacted', { message: 'old summary' }),
      makeLine(null, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm2', text: 'dropped' } }),
      makeLine(null, 'event_msg', { type: 'task_complete', turn_id: 't1' }),
    ];
    const orig = `${rows.join('\n')}\n`;
    fs.writeFileSync(legacyFile, orig, 'utf8');
    const histDb = makeHistoryDb(home, TID);

    const chain = loadRolloutChain(legacyFile, home);
    expect(chain.paginated).toBe(false);
    const plan = planRolloutCut(chain, { mode: 'through-item', turnId: 't1', itemId: 'm1' })!;
    const applied = await applyRolloutCut(home, TID, chain, plan, 1797585600000);

    expect(applied.branchPath).toBeNull();
    expect(applied.backupPath).toContain(path.join(home, CODEX_REWOUND_DIR, TID));
    expect(applied.backupPath!.includes(path.join(home, 'sessions'))).toBe(false);
    expect(fs.readFileSync(applied.backupPath!, 'utf8')).toBe(orig);

    const cutText = fs.readFileSync(legacyFile, 'utf8');
    expect(cutText).toContain('"m1"');
    expect(cutText).not.toContain('"compacted"');
    expect(cutText).not.toContain('"m2"');
    expect(cutText).toContain('"task_complete"');

    // thread_history_1.sqlite rows cleared for TID
    {
      const db = new DatabaseSync(histDb, { readOnly: true });
      expect(db.prepare('SELECT count(*) as n FROM thread_items WHERE thread_id = ?').get(TID)).toEqual({ n: 0 });
      expect(db.prepare('SELECT count(*) as n FROM thread_history_projection_state WHERE thread_id = ?').get(TID)).toEqual({ n: 0 });
      db.close();
    }

    // Restore puts original bytes back and deletes backup
    await applied.restore();
    expect(fs.readFileSync(legacyFile, 'utf8')).toBe(orig);
    expect(fs.existsSync(applied.backupPath!)).toBe(false);
  });

  it('paginated rewind to empty omits history_base (ordinal 0), and depth-2 jump back into root re-parents directly onto root', async () => {
    const rootFile = path.join(dayDir, `rollout-2026-12-18T12-00-00-${TID}.jsonl`);
    const rootRows = [
      makeLine(0, 'session_meta', { id: TID, history_mode: 'paginated', cwd: 'C:\\proj' }),
      makeLine(1, 'event_msg', { type: 'task_started', turn_id: 't1' }),
      makeLine(2, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'u1' } }),
      makeLine(3, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm1', text: 'ALPHA' } }),
      makeLine(4, 'response_item', { type: 'message', id: 'm1', role: 'assistant' }),
      makeLine(5, 'event_msg', { type: 'task_complete', turn_id: 't1', last_agent_message: 'ALPHA' }),
      makeLine(6, 'event_msg', { type: 'task_started', turn_id: 't2' }),
      makeLine(7, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'UserMessage', id: 'u2' } }),
      makeLine(8, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'AgentMessage', id: 'm2', text: 'BETA' } }),
      makeLine(9, 'response_item', { type: 'message', id: 'm2', role: 'assistant' }),
      makeLine(10, 'event_msg', { type: 'task_complete', turn_id: 't2', last_agent_message: 'BETA' }),
    ];
    fs.writeFileSync(rootFile, `${rootRows.join('\n')}\n`, 'utf8');
    makeStateDb(home, TID, rootFile, 'paginated');

    // Branch 1 cuts at end of m2 (inside root), then adds t3 in branch 1
    const c1 = loadRolloutChain(rootFile, home);
    const p1 = planRolloutCut(c1, { mode: 'through-item', turnId: 't2', itemId: 'm2' })!;
    const a1 = await applyRolloutCut(home, TID, c1, p1, 1797585600000);
    fs.appendFileSync(
      a1.branchPath!,
      [
        makeLine(12, 'event_msg', { type: 'task_started', turn_id: 't3' }),
        makeLine(13, 'event_msg', { type: 'item_completed', turn_id: 't3', item: { type: 'UserMessage', id: 'u3' } }),
        makeLine(14, 'event_msg', { type: 'item_completed', turn_id: 't3', item: { type: 'AgentMessage', id: 'm3', text: 'GAMMA' } }),
        makeLine(15, 'event_msg', { type: 'task_complete', turn_id: 't3' }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Branch 2 jumps all the way back to m1 inside root!
    const c2 = loadRolloutChain(a1.branchPath!, home);
    const p2 = planRolloutCut(c2, { mode: 'through-item', turnId: 't1', itemId: 'm1' })!;
    const a2 = await applyRolloutCut(home, TID, c2, p2, 1797585602000);
    const b2Meta = JSON.parse(fs.readFileSync(a2.branchPath!, 'utf8').split('\n')[0]);
    expect(b2Meta.payload.history_base.thread_id).toBe(TID);
    expect(b2Meta.payload.history_base.end_ordinal_exclusive).toBe(5);

    // Branch 3 rewinds before first turn → empty conversation (ordinal 0, no history_base)
    const c3 = loadRolloutChain(a2.branchPath!, home);
    const p3 = planRolloutCut(c3, { mode: 'before-turn', turnId: 't1' })!;
    expect(p3.toEmpty).toBe(true);
    const a3 = await applyRolloutCut(home, TID, c3, p3, 1797585604000);
    const b3Lines = fs.readFileSync(a3.branchPath!, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(b3Lines).toHaveLength(1);
    expect(b3Lines[0].ordinal).toBe(0);
    expect(b3Lines[0].payload.history_base).toBeUndefined();
  });

  it('K1: unclosed function_call in aborted Turn 1 never leaks into Turn 2 mid-turn or steer cuts; unclosed call in SAME turn flags unclosedCall', async () => {
    const file = path.join(dayDir, `rollout-2026-12-18T12-00-00-${TID}.jsonl`);
    const rows = [
      makeLine(0, 'session_meta', { id: TID, history_mode: 'paginated', cwd: 'C:\\proj' }),
      // Turn 1: aborted with an unclosed function_call!
      makeLine(1, 'event_msg', { type: 'task_started', turn_id: 't1' }),
      makeLine(2, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'u1' } }),
      makeLine(3, 'response_item', { type: 'function_call', id: 'fc_aborted', call_id: 'call_aborted', name: 'exec_command', arguments: '{}' }),
      makeLine(4, 'event_msg', { type: 'turn_aborted', turn_id: 't1' }),
      // Turn 2: intermediate text -> steer -> later text
      makeLine(5, 'event_msg', { type: 'task_started', turn_id: 't2' }),
      makeLine(6, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'UserMessage', id: 'u2' } }),
      makeLine(7, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'AgentMessage', id: 'm2a', text: 'mid' } }),
      makeLine(8, 'response_item', { type: 'message', id: 'm2a', role: 'assistant', content: [{ type: 'output_text', text: 'mid' }] }),
      makeLine(9, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'steer' }] }),
      makeLine(10, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'UserMessage', id: 'u2s' } }),
      makeLine(11, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'AgentMessage', id: 'm2b', text: 'tail' } }),
      makeLine(12, 'response_item', { type: 'message', id: 'm2b', role: 'assistant', content: [{ type: 'output_text', text: 'tail' }] }),
      makeLine(13, 'event_msg', { type: 'task_complete', turn_id: 't2' }),
    ];
    fs.writeFileSync(file, `${rows.join('\n')}\n`, 'utf8');
    const chain = loadRolloutChain(file, home);

    // Mid-turn cut at m2a stops cleanly at line 8 (NOT dragged to line 13 / isNoop!)
    const pMid = planRolloutCut(chain, { mode: 'through-item', turnId: 't2', itemId: 'm2a' })!;
    expect(pMid.unclosedCall).toBe(false);
    expect(pMid.isNoop).toBe(false);
    expect(pMid.cutIdx).toBe(8);
    expect(pMid.droppedItemIds.has('m2b')).toBe(true);

    // Steer cut at u2s stops at line 8 and never crosses back into Turn 1
    const pSteer = planRolloutCut(chain, { mode: 'before-user', turnId: 't2', itemId: 'u2s' })!;
    expect(pSteer.unclosedCall).toBe(false);
    expect(pSteer.cutIdx).toBe(8);

    // Unclosed call INSIDE the SAME turn (cutting at call_aborted inside t1) sets unclosedCall: true and refuses!
    const pUnclosed = planRolloutCut(chain, { mode: 'through-item', turnId: 't1', itemId: 'call_aborted' })!;
    expect(pUnclosed.unclosedCall).toBe(true);
    makeStateDb(home, TID, file, 'paginated');
    await expect(applyRolloutCut(home, TID, chain, pUnclosed)).rejects.toThrow(/незавершённый вызов инструмента/);
  });

  it('V6: steer and before-turn strip ONLY one per-prompt QED developer hook, keeping system and persistent restyle/profile developer messages', () => {
    const file = path.join(dayDir, `rollout-2026-12-18T12-00-00-${TID}.jsonl`);
    const rows = [
      makeLine(0, 'session_meta', { id: TID, history_mode: 'paginated', cwd: 'C:\\proj' }),
      makeLine(1, 'event_msg', { type: 'task_started', turn_id: 't1' }),
      makeLine(2, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'u1' } }),
      makeLine(3, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm1', text: 'a' } }),
      makeLine(4, 'response_item', { type: 'message', id: 'm1', role: 'assistant' }),
      // System developer message + persistent QED restyle + per-prompt QED steer hook
      makeLine(5, 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'System policy' }] }),
      makeLine(6, 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'QED: с этого сообщения пиши человеку кратко' }] }),
      makeLine(7, 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'QED: контекст для steer' }] }),
      makeLine(8, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'steer' }] }),
      makeLine(9, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'u1_steer' } }),
      makeLine(10, 'event_msg', { type: 'task_complete', turn_id: 't1' }),
      // Between turns: persistent profile note + per-prompt QED hook before Turn 2
      makeLine(11, 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'QED: с этого сообщения действуют инструкции профиля «X»' }] }),
      makeLine(12, 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'QED: контекст хода 2' }] }),
      makeLine(13, 'event_msg', { type: 'task_started', turn_id: 't2' }),
      makeLine(14, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'UserMessage', id: 'u2' } }),
    ];
    fs.writeFileSync(file, `${rows.join('\n')}\n`, 'utf8');
    const chain = loadRolloutChain(file, home);

    // Steer cut drops line 7 (per-prompt hook) + 8 + 9, KEEPS lines 5 (system) and 6 (restyle)!
    const pSteer = planRolloutCut(chain, { mode: 'before-user', turnId: 't1', itemId: 'u1_steer' })!;
    expect(pSteer.cutIdx).toBe(6);

    // before-turn t2 drops line 12 (per-prompt hook for t2), KEEPS line 11 (profile instructions)!
    const pT2 = planRolloutCut(chain, { mode: 'before-turn', turnId: 't2' })!;
    expect(pT2.cutIdx).toBe(11);
  });

  it('K6/K7/V9/NULL updated_at_ms: enforces disk size guard, SQLite CAS, NULL updated_at_ms restoration, and refuses paginated thread without SQLite', async () => {
    const file = path.join(dayDir, `rollout-2026-12-18T12-00-00-${TID}.jsonl`);
    const rows = [
      makeLine(0, 'session_meta', { id: TID, history_mode: 'paginated', cwd: 'C:\\proj' }),
      makeLine(1, 'event_msg', { type: 'task_started', turn_id: 't1' }),
      makeLine(2, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'u1' } }),
      makeLine(3, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm1', text: 'one' } }),
      makeLine(4, 'response_item', { type: 'message', id: 'm1', role: 'assistant' }),
      makeLine(5, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm2', text: 'two' } }),
      makeLine(6, 'event_msg', { type: 'task_complete', turn_id: 't1' }),
    ];
    const orig = `${rows.join('\n')}\n`;
    fs.writeFileSync(file, orig, 'utf8');
    const chain = loadRolloutChain(file, home);
    const plan = planRolloutCut(chain, { mode: 'through-item', turnId: 't1', itemId: 'm1' })!;

    // V9: missing state_*.sqlite refuses cleanly and NEVER overwrites paginated rollout in-place!
    await expect(applyRolloutCut(home, TID, chain, plan)).rejects.toThrow(/state_\*\.sqlite/);
    expect(fs.readFileSync(file, 'utf8')).toBe(orig);

    // Insert SQLite row with updated_at_ms = NULL (Meloch 4)
    const stateDb = path.join(home, 'state_5.sqlite');
    const db = new DatabaseSync(stateDb);
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER, history_mode TEXT NOT NULL DEFAULT 'paginated');`);
    db.prepare('INSERT INTO threads (id, rollout_path, updated_at, updated_at_ms, history_mode) VALUES (?, ?, ?, ?, ?)').run(TID, file, 100, null, 'paginated');
    db.close();

    // K6: if rollout grew on disk after planning, refuse before mutating SQLite
    fs.appendFileSync(file, makeLine(7, 'event_msg', { type: 'task_started', turn_id: 't2' }) + '\n');
    await expect(applyRolloutCut(home, TID, chain, plan)).rejects.toThrow(/изменился на диске/);
    fs.writeFileSync(file, orig, 'utf8');

    // Apply cleanly and restore → updated_at_ms returns to NULL (NOT a timestamp!)
    const applied = await applyRolloutCut(home, TID, chain, plan, 1797585600000);
    await applied.restore();
    {
      const ro = new DatabaseSync(stateDb, { readOnly: true });
      const row = ro.prepare('SELECT rollout_path, updated_at, updated_at_ms FROM threads WHERE id = ?').get(TID) as { rollout_path: string; updated_at: number; updated_at_ms: number | null };
      ro.close();
      expect(row).toEqual({ rollout_path: file, updated_at: 100, updated_at_ms: null });
    }

    // K7: if SQLite moved to another branch before apply, stale plan is rejected!
    const otherBranch = path.join(dayDir, `rollout-2026-12-18T12-05-00-${TID}_dddddddd-0000-4000-8000-000000500093.jsonl`);
    fs.writeFileSync(otherBranch, orig, 'utf8');
    {
      const rw = new DatabaseSync(stateDb);
      rw.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(otherBranch, TID);
      rw.close();
    }
    await expect(applyRolloutCut(home, TID, chain, plan)).rejects.toThrow(/перешёл на другую ветку/);
  });

  it('V11 & K8: legacy rollout ignores turns undone by thread_rolled_back and preserves backup if restore fails', async () => {
    const legacyFile = path.join(dayDir, `rollout-2026-12-18T12-00-00-${TID}.jsonl`);
    const rows = [
      makeLine(null, 'session_meta', { id: TID, history_mode: 'legacy', cwd: 'C:\\proj' }),
      makeLine(null, 'event_msg', { type: 'task_started', turn_id: 't1' }),
      makeLine(null, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'u1' } }),
      makeLine(null, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm1', text: 'kept' } }),
      makeLine(null, 'event_msg', { type: 'task_complete', turn_id: 't1' }),
      // Turn 2 was ALREADY rolled back by Codex (`thread_rolled_back` num_turns: 1)
      makeLine(null, 'event_msg', { type: 'task_started', turn_id: 't2' }),
      makeLine(null, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'FileChange', id: 'fc_old', status: 'completed', changes: { 'C:\\proj\\already-undone.txt': { type: 'add', content: 'x' } } } }),
      makeLine(null, 'event_msg', { type: 'task_complete', turn_id: 't2' }),
      makeLine(null, 'event_msg', { type: 'thread_rolled_back', num_turns: 1 }),
      // Turn 3 is live
      makeLine(null, 'event_msg', { type: 'task_started', turn_id: 't3' }),
      makeLine(null, 'event_msg', { type: 'item_completed', turn_id: 't3', item: { type: 'UserMessage', id: 'u3' } }),
      makeLine(null, 'event_msg', { type: 'item_completed', turn_id: 't3', item: { type: 'FileChange', id: 'fc_live', status: 'completed', changes: { 'C:\\proj\\live.txt': { type: 'add', content: 'y' } } } }),
      makeLine(null, 'event_msg', { type: 'task_complete', turn_id: 't3' }),
    ];
    fs.writeFileSync(legacyFile, `${rows.join('\n')}\n`, 'utf8');
    const chain = loadRolloutChain(legacyFile, home);
    const plan = planRolloutCut(chain, { mode: 'through-item', turnId: 't1', itemId: 'm1' })!;
    // Only fc_live is dropped — fc_old from already-rolled-back Turn 2 MUST NOT be reverted again!
    expect(plan.droppedRolloutChanges('C:\\proj').map((c) => c.item)).toEqual(['fc_live']);
    expect(plan.droppedItemIds.has('fc_old')).toBe(false);

    // K8: transactional projection clear rolls back all 3 tables on SQLite error and restores original file
    const brokenHistDb = path.join(home, 'thread_history_1.sqlite');
    {
      const db = new DatabaseSync(brokenHistDb);
      db.exec('CREATE TABLE thread_turns (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL); CREATE TABLE thread_items (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT NOT NULL);');
      db.prepare('INSERT INTO thread_turns VALUES (?, ?)').run(TID, 't1');
      db.prepare('INSERT INTO thread_items VALUES (?, ?, ?)').run(TID, 't1', 'i1');
      db.close();
    }
    const origBytes = fs.readFileSync(legacyFile, 'utf8');
    await expect(applyRolloutCut(home, TID, chain, plan)).rejects.toThrow(/thread_history_projection_state/);
    // Original file restored AND SQLite transaction rolled back thread_turns/thread_items!
    expect(fs.readFileSync(legacyFile, 'utf8')).toBe(origBytes);
    {
      const ro = new DatabaseSync(brokenHistDb, { readOnly: true });
      expect(ro.prepare('SELECT count(*) as n FROM thread_turns WHERE thread_id = ?').get(TID)).toEqual({ n: 1 });
      expect(ro.prepare('SELECT count(*) as n FROM thread_items WHERE thread_id = ?').get(TID)).toEqual({ n: 1 });
      ro.close();
    }
  });

  it('КР7: steer with a parallel open tool call refuses with unclosedCall instead of walking back over completed FileChange', async () => {
    const file = path.join(dayDir, `rollout-2026-12-18T12-00-00-${TID}.jsonl`);
    const rows = [
      makeLine(0, 'session_meta', { id: TID, history_mode: 'paginated', cwd: 'C:\\proj' }),
      makeLine(1, 'event_msg', { type: 'task_started', turn_id: 't1' }),
      makeLine(2, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'u1' } }),
      makeLine(3, 'response_item', { type: 'function_call', id: 'cmd_item', call_id: 'call_cmd', name: 'exec_command', arguments: '{}' }),
      makeLine(4, 'response_item', { type: 'custom_tool_call', id: 'fc_item', call_id: 'call_fc', name: 'apply_patch', input: '' }),
      makeLine(5, 'event_msg', {
        type: 'item_completed',
        turn_id: 't1',
        item: { type: 'FileChange', id: 'call_fc', status: 'completed', changes: { 'C:\\proj\\a.txt': { type: 'update', unified_diff: '@@ -1 +1 @@\n-A\n+B\n' } } },
      }),
      makeLine(6, 'response_item', { type: 'custom_tool_call_output', call_id: 'call_fc', output: 'ok' }),
      makeLine(7, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'steer' }] }),
      makeLine(8, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'u_steer' } }),
      makeLine(9, 'response_item', { type: 'function_call_output', call_id: 'call_cmd', output: 'done' }),
      makeLine(10, 'event_msg', { type: 'task_complete', turn_id: 't1' }),
    ];
    fs.writeFileSync(file, `${rows.join('\n')}\n`, 'utf8');
    makeStateDb(home, TID, file, 'paginated');

    const chain = loadRolloutChain(file, home);
    const plan = planRolloutCut(chain, { mode: 'before-user', turnId: 't1', itemId: 'u_steer' })!;
    expect(plan.unclosedCall).toBe(true);
    expect(plan.unclosedReason).toBe('steer-open-call');
    // MUST NOT have walked backward over `call_fc`!
    expect(plan.keptItemIds.has('call_fc')).toBe(true);
    await expect(applyRolloutCut(home, TID, chain, plan)).rejects.toThrow(/параллельный вызов инструмента/);
  });

  it('ВР8: parallel FileChange item_completed separated by token_count metadata stays in keptItemIds matching API history', () => {
    const file = path.join(dayDir, `rollout-2026-12-18T12-00-00-${TID}.jsonl`);
    const rows = [
      makeLine(0, 'session_meta', { id: TID, history_mode: 'paginated', cwd: 'C:\\proj' }),
      makeLine(1, 'event_msg', { type: 'task_started', turn_id: 't1' }),
      makeLine(2, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'u1' } }),
      makeLine(3, 'response_item', { type: 'function_call', call_id: 'call_cmd', name: 'exec_command', arguments: '{}' }),
      makeLine(4, 'response_item', { type: 'custom_tool_call', call_id: 'call_fc', name: 'apply_patch', input: '' }),
      makeLine(5, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'CommandExecution', id: 'call_cmd' } }),
      makeLine(6, 'response_item', { type: 'function_call_output', call_id: 'call_cmd', output: 'ok' }),
      makeLine(7, 'response_item', { type: 'custom_tool_call_output', call_id: 'call_fc', output: 'patched' }),
      makeLine(8, 'event_msg', { type: 'token_count', info: { total_token_usage: { total_tokens: 100 } } }),
      makeLine(9, 'turn_context', { cwd: 'C:\\proj' }),
      makeLine(10, 'event_msg', {
        type: 'item_completed',
        turn_id: 't1',
        item: { type: 'FileChange', id: 'call_fc', status: 'completed', changes: { 'C:\\proj\\a.txt': { type: 'update', unified_diff: '@@ -1 +1 @@\n-A\n+B\n' } } },
      }),
      makeLine(11, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm1', text: 'after' } }),
      makeLine(12, 'event_msg', { type: 'task_complete', turn_id: 't1' }),
    ];
    fs.writeFileSync(file, `${rows.join('\n')}\n`, 'utf8');
    const chain = loadRolloutChain(file, home);

    const plan = planRolloutCut(chain, { mode: 'through-item', turnId: 't1', itemId: 'call_cmd' })!;
    expect(plan.unclosedCall).toBe(false);
    expect(plan.cutIdx).toBe(10);
    expect(plan.keptItemIds.has('call_cmd')).toBe(true);
    expect(plan.keptItemIds.has('call_fc')).toBe(true);
    expect(plan.droppedItemIds.has('call_fc')).toBe(false);
    expect(plan.droppedItemIds.has('m1')).toBe(true);
    expect(plan.droppedRolloutChanges('C:\\proj')).toEqual([]);
  });

  it('ВР3 & ВР4: hasSignificantTailInTurn detects post-task_complete compacted and developer records; hasPerPromptDeveloperBeforeTurn detects QED prompt hooks only', () => {
    const file = path.join(dayDir, `rollout-2026-12-18T12-00-00-${TID}.jsonl`);
    const rows = [
      makeLine(0, 'session_meta', { id: TID, history_mode: 'paginated', cwd: 'C:\\proj' }),
      makeLine(1, 'event_msg', { type: 'task_started', turn_id: 't1' }),
      makeLine(2, 'event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm1', text: 'one' } }),
      makeLine(3, 'response_item', { type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: 'one' }] }),
      makeLine(4, 'event_msg', { type: 'task_complete', turn_id: 't1' }),
      makeLine(5, 'compacted', { message: 'post-complete summary' }),
      // Turn 2: developer inside turn before task_complete
      makeLine(6, 'event_msg', { type: 'task_started', turn_id: 't2' }),
      makeLine(7, 'event_msg', { type: 'item_completed', turn_id: 't2', item: { type: 'AgentMessage', id: 'm2', text: 'two' } }),
      makeLine(8, 'response_item', { type: 'message', id: 'm2', role: 'assistant', content: [{ type: 'output_text', text: 'two' }] }),
      makeLine(9, 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'QED: контекст внутри хода' }] }),
      makeLine(10, 'event_msg', { type: 'task_complete', turn_id: 't2' }),
      // Turn 3 preceded by persistent profile developer note (NOT per-prompt)
      makeLine(11, 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'QED: с этого сообщения действуют инструкции профиля «X»' }] }),
      makeLine(12, 'event_msg', { type: 'task_started', turn_id: 't3' }),
      makeLine(13, 'event_msg', { type: 'item_completed', turn_id: 't3', item: { type: 'AgentMessage', id: 'm3', text: 'three' } }),
      makeLine(14, 'response_item', { type: 'message', id: 'm3', role: 'assistant', content: [{ type: 'output_text', text: 'three' }] }),
      makeLine(15, 'event_msg', { type: 'token_count', info: {} }),
      makeLine(16, 'event_msg', { type: 'task_complete', turn_id: 't3' }),
      // Turn 4 preceded by per-prompt QED developer hook
      makeLine(17, 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'QED: это сообщение пришло с телефона' }] }),
      makeLine(18, 'event_msg', { type: 'task_started', turn_id: 't4' }),
      makeLine(19, 'event_msg', { type: 'item_completed', turn_id: 't4', item: { type: 'AgentMessage', id: 'm4', text: 'four' } }),
      makeLine(20, 'response_item', { type: 'message', id: 'm4', role: 'assistant', content: [{ type: 'output_text', text: 'four' }] }),
      makeLine(21, 'event_msg', { type: 'task_complete', turn_id: 't4' }),
    ];
    fs.writeFileSync(file, `${rows.join('\n')}\n`, 'utf8');
    const chain = loadRolloutChain(file, home);

    // ВР3: post-task_complete `compacted` (line 5) after m1 (line 3) IS detected!
    expect(hasSignificantTailInTurn(chain, 't1', 3)).toBe(true);
    // ВР3: `developer` before task_complete (line 9) after m2 (line 8) IS detected!
    expect(hasSignificantTailInTurn(chain, 't2', 8)).toBe(true);
    // Clean turn m4 -> task_complete -> EOF has NO significant tail
    expect(hasSignificantTailInTurn(chain, 't4', 20)).toBe(false);

    // ВР4: persistent profile instruction before t3 is FALSE; per-prompt QED note before t4 is TRUE!
    expect(hasPerPromptDeveloperBeforeTurn(chain, 't3')).toBe(false);
    expect(hasPerPromptDeveloperBeforeTurn(chain, 't4')).toBe(true);
  });

  it('ВР2 & Ж2: rolloutToHistory parses classic legacy rollouts without item_completed; chunked loadRolloutChain handles tiny 32-byte UTF-8 chunks identically', () => {
    const legacyFile = path.join(dayDir, `rollout-2026-12-18T12-00-00-${TID}.jsonl`);
    const rows = [
      makeLine(null, 'session_meta', { id: TID, history_mode: 'legacy', cwd: 'C:\\proj' }),
      makeLine(null, 'event_msg', { type: 'task_started', turn_id: 'leg-1' }),
      makeLine(null, 'event_msg', { type: 'user_message', message: 'Привет из классического legacy 🚀' }),
      makeLine(null, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Привет из классического legacy 🚀' }] }),
      makeLine(null, 'response_item', { type: 'function_call', call_id: 'c1', name: 'exec', arguments: '{"cmd":"echo hi"}' }),
      makeLine(null, 'response_item', { type: 'function_call_output', call_id: 'c1', output: 'hi\n' }),
      makeLine(null, 'response_item', { type: 'message', id: 'msg_leg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Ответ классического legacy' }] }),
      makeLine(null, 'event_msg', { type: 'task_complete', turn_id: 'leg-1' }),
    ];
    fs.writeFileSync(legacyFile, `${rows.join('\n')}\n`, 'utf8');

    // Ж2: 32-byte chunked load produces byte-for-byte identical lines & byte offsets as full-chunk load!
    const fullChain = loadRolloutChain(legacyFile, home);
    const tinyChain = loadRolloutChain(legacyFile, home, 32);
    expect(tinyChain.activeSize).toBe(fullChain.activeSize);
    expect(tinyChain.lines.map((l) => [l.startByte, l.endByte, l.type, l.payloadType, l.legacyUserText, l.legacyAssistantText])).toEqual(
      fullChain.lines.map((l) => [l.startByte, l.endByte, l.type, l.payloadType, l.legacyUserText, l.legacyAssistantText]),
    );

    // ВР2: rolloutToHistory reconstructs userMessage + commandExecution + agentMessage without any item_completed!
    const h = rolloutToHistory(tinyChain, 'C:\\proj');
    expect(h.turns).toHaveLength(1);
    expect(h.turns[0].id).toBe('leg-1');
    expect(h.items.map((e) => (e.item as { type: string }).type)).toEqual(['userMessage', 'commandExecution', 'agentMessage']);
    expect(h.items[0].item).toMatchObject({ content: [{ type: 'text', text: 'Привет из классического legacy 🚀' }] });
    expect(h.items[1].item).toMatchObject({ id: 'c1', command: 'echo hi', aggregatedOutput: 'hi\n' });
    expect(h.items[2].item).toMatchObject({ id: 'msg_leg_1', text: 'Ответ классического legacy' });

    // Rewind planning also resolves synthesized legacy item IDs!
    const userId = (h.items[0].item as { id: string }).id;
    expect(planRolloutCut(tinyChain, { mode: 'before-user', turnId: 'leg-1', itemId: userId })?.toEmpty).toBe(true);
    expect(planRolloutCut(tinyChain, { mode: 'through-item', turnId: 'leg-1', itemId: 'c1' })?.cutIdx).toBe(5);
  });

  it('ВР2 & КР2: synthetic legacy-turn-2 without task_started resolves in planRolloutCut/applyRolloutCut, and legacy double-fault throws RolloutCutStateError(unknown)', async () => {
    const legacyFile = path.join(dayDir, `rollout-2026-12-18T12-00-00-${TID}.jsonl`);
    const rows = [
      makeLine(null, 'session_meta', { id: TID, history_mode: 'legacy', cwd: 'C:\\proj' }),
      makeLine(null, 'event_msg', { type: 'user_message', message: 'Первый вопрос' }),
      makeLine(null, 'response_item', { type: 'message', id: 'a1', role: 'assistant', content: [{ type: 'output_text', text: 'Первый ответ' }] }),
      makeLine(null, 'event_msg', { type: 'user_message', message: 'Второй вопрос' }),
      makeLine(null, 'response_item', { type: 'message', id: 'a2', role: 'assistant', content: [{ type: 'output_text', text: 'Второй ответ' }] }),
    ];
    fs.writeFileSync(legacyFile, `${rows.join('\n')}\n`, 'utf8');

    const chain = loadRolloutChain(legacyFile, home);
    const h = rolloutToHistory(chain, 'C:\\proj');
    expect(h.turns.map((t) => t.id)).toEqual(['legacy-turn-1', 'legacy-turn-2']);

    // ВР2: cutting `before-turn` on synthetic `legacy-turn-2` succeeds cleanly without `task_started`!
    const plan = planRolloutCut(chain, { mode: 'before-turn', turnId: 'legacy-turn-2' });
    expect(plan).not.toBeNull();
    expect(plan!.toEmpty).toBe(false);
    expect(plan!.cutIdx).toBe(2);
    expect(plan!.needsTaskComplete).toBe(false);

    // Double-fault (КР2): broken thread_history DB fails clearThreadHistoryProjection AND restore copyFile fails -> RolloutCutStateError('unknown')!
    const brokenHistDb = path.join(home, 'thread_history_1.sqlite');
    {
      const db = new DatabaseSync(brokenHistDb);
      db.exec('CREATE TABLE thread_turns (thread_id TEXT NOT NULL);');
      db.close();
    }
    const origCopy = fs.promises.copyFile.bind(fs.promises);
    let copyN = 0;
    const spy = vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (...args) => {
      copyN++;
      if (copyN === 2) throw new Error('EPERM restore failed');
      return origCopy(...args);
    });
    try {
      let caught: unknown;
      try {
        await applyRolloutCut(home, TID, chain, plan!);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(RolloutCutStateError);
      expect((caught as RolloutCutStateError).cutState).toBe('unknown');
    } finally {
      spy.mockRestore();
    }

    // Clean cut (without broken DB) removes turn 2 and keeps turn 1!
    fs.rmSync(brokenHistDb, { force: true });
    fs.writeFileSync(legacyFile, `${rows.join('\n')}\n`, 'utf8');
    const freshChain = loadRolloutChain(legacyFile, home);
    const freshPlan = planRolloutCut(freshChain, { mode: 'before-turn', turnId: 'legacy-turn-2' })!;
    await applyRolloutCut(home, TID, freshChain, freshPlan);
    const cutText = fs.readFileSync(legacyFile, 'utf8');
    expect(cutText).toContain('Первый ответ');
    expect(cutText).not.toContain('Второй вопрос');
    expect(cutText).not.toContain('task_complete');
  });
});
