import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from '../serve.js';
import { runIndexPass, type StatsPaths } from './indexer.js';
import {
  initialAgyJournalState,
  initialCodexFileState,
  parseAgyJournalChunk,
  parseClaudeJsonlChunk,
  parseClaudeStatsCache,
  parseCodexRolloutChunk,
} from './parsers.js';
import { decodeAgyGenMeta, decodeAgyStepMeta, isExcludedModel, normalizeAgyModelName } from './proto.js';
import { computeStreak, queryStats, queryStatsSummary } from './query.js';
import { openStatsDb, statsDbPath } from './schema.js';
import { computeActiveDelta, localDay, localMidnightEndMs } from './time.js';

const tmpDirs: string[] = [];

function makeTmpDir(prefix = 'qed-stats-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore Windows lock */
    }
  }
});

// ---------- Minimal protobuf encoder for synthetic Antigravity `.db` tests ----------

function encodeVarint(value: number): number[] {
  let v = BigInt(Math.max(0, Math.floor(value)));
  const out: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return out;
}

function pbVarint(field: number, value: number): Buffer {
  return Buffer.from([...encodeVarint((field << 3) | 0), ...encodeVarint(value)]);
}

function pbBytes(field: number, data: Buffer | string): Buffer {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return Buffer.concat([Buffer.from([...encodeVarint((field << 3) | 2), ...encodeVarint(buf.length)]), buf]);
}

function pbTimestamp(ms: number): Buffer {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return Buffer.concat([pbVarint(1, sec), pbVarint(2, nanos)]);
}

function pbMapEntry(key: string, val: string): Buffer {
  return Buffer.concat([pbBytes(1, key), pbBytes(2, val)]);
}

function makeAgyGenMetaBlob(opts: {
  enumId: number;
  slug?: string;
  displayName?: string;
  parentCascadeId?: string;
  subagentType?: string;
}): Buffer {
  const parts: Buffer[] = [pbVarint(3, opts.enumId)];
  if (opts.slug) parts.push(pbBytes(19, opts.slug));
  if (opts.parentCascadeId) parts.push(pbBytes(20, pbMapEntry('parent_cascade_id', opts.parentCascadeId)));
  if (opts.subagentType) parts.push(pbBytes(20, pbMapEntry('subagent_type', opts.subagentType)));
  if (opts.displayName) parts.push(pbBytes(21, opts.displayName));
  return pbBytes(1, Buffer.concat(parts));
}

function makeAgyStepMetaBlob(opts: {
  createdMs: number;
  completedMs?: number;
  enumId: number;
  input: number;
  output: number;
  cacheWrite?: number;
  cacheRead?: number;
  thought?: number;
  responseId: string;
}): Buffer {
  const thought = opts.thought ?? 0;
  const respTok = Math.max(0, opts.output - thought);
  const usage = Buffer.concat([
    pbVarint(1, opts.enumId),
    pbVarint(2, opts.input),
    pbVarint(3, opts.output),
    ...(opts.cacheWrite ? [pbVarint(4, opts.cacheWrite)] : []),
    ...(opts.cacheRead ? [pbVarint(5, opts.cacheRead)] : []),
    pbBytes(7, opts.responseId),
    ...(thought ? [pbVarint(9, thought)] : []),
    pbVarint(10, respTok),
  ]);
  return Buffer.concat([
    pbBytes(1, pbTimestamp(opts.createdMs)),
    ...(opts.completedMs ? [pbBytes(8, pbTimestamp(opts.completedMs))] : []),
    pbBytes(9, usage),
    pbVarint(11, opts.enumId),
  ]);
}

function createSyntheticAgyDb(
  dbPath: string,
  convId: string,
  genMetas: Buffer[],
  steps: Array<{ idx: number; meta: Buffer }>,
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
    `);
    db.prepare('INSERT INTO trajectory_meta (trajectory_id, cascade_id) VALUES (?, ?)').run(`traj-${convId}`, convId);
    const insGm = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
    genMetas.forEach((b, i) => insGm.run(i, b));
    const insStep = db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)');
    for (const s of steps) insStep.run(s.idx, s.meta);
  } finally {
    db.close();
  }
}

// ---------- Unit tests: time, protobuf, parsers -------------------------------------------------

describe('stats time & active duration', () => {
  it('computes 15-minute active session time preserving long steps and capping idle gaps', () => {
    const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
    // Point events + 30-min autonomous step + 2-hour idle gap (ignored!) + 5-min active tail
    const batch1: Array<[number, number]> = [
      [t0, t0],
      [t0 + 60_000, t0 + 60_000], // +1 min
      [t0 + 120_000, t0 + 120_000 + 30 * 60_000], // +1 min gap + 30 min uninterrupted step
      [t0 + 3 * 3600_000, t0 + 3 * 3600_000], // >15 min gap -> +0
      [t0 + 3 * 3600_000 + 5 * 60_000, t0 + 3 * 3600_000 + 5 * 60_000], // +5 min
    ];
    const r1 = computeActiveDelta(batch1, null);
    expect(r1.addedMs).toBe(37 * 60_000);

    // Incremental continuation: 10 min after previous lastTs -> adds 10 min
    const r2 = computeActiveDelta([[r1.lastTs! + 10 * 60_000, r1.lastTs! + 10 * 60_000]], r1.lastTs);
    expect(r2.addedMs).toBe(10 * 60_000);
  });

  it('computes streak with grace window until end of today', () => {
    const active = new Set(['2026-12-23', '2026-12-24', '2026-12-25']);
    const grace = computeStreak(active, '2026-12-26', null);
    expect(grace.current).toBe(3);
    expect(grace.active_today).toBe(false);
    expect(grace.record).toBe(3);

    const broken = computeStreak(active, '2026-12-27', null);
    expect(broken.current).toBe(0);
    expect(broken.record).toBe(3);
    expect(broken.record_start).toBe('2026-12-23');
    expect(broken.record_end).toBe('2026-12-25');
  });

  it('computes localMidnightEndMs accurately for explicit IANA timezone', () => {
    // 2026-12-23 end in Europe/Moscow (+03:00) == 2026-12-23T21:00:00.000Z
    expect(localMidnightEndMs('2026-12-23', 'Europe/Moscow')).toBe(Date.parse('2026-12-23T21:00:00.000Z'));
    expect(localDay(Date.parse('2026-12-23T21:00:00.000Z'), 'Europe/Moscow')).toBe('2026-12-24');
  });
});

describe('stats protobuf decoder & model normalization', () => {
  it('decodes Antigravity gen_metadata and steps.metadata and normalizes duplicate display names', () => {
    const gm1 = makeAgyGenMetaBlob({ enumId: 1535, slug: 'gemini-4-neon', displayName: 'Gemini 4 Neon (XHigh)' });
    const gm2 = makeAgyGenMetaBlob({ enumId: 1535, displayName: 'Gemini Neon (XHigh)', parentCascadeId: 'parent-1', subagentType: 'research' });

    const d1 = decodeAgyGenMeta(gm1);
    expect(d1.modelEnum).toBe(1535);
    expect(d1.modelSlug).toBe('gemini-4-neon');
    expect(normalizeAgyModelName(d1.modelSlug, d1.displayName)).toBe('gemini-4-neon-xhigh');

    const d2 = decodeAgyGenMeta(gm2);
    expect(d2.parentCascadeId).toBe('parent-1');
    expect(d2.subagentType).toBe('research');

    const created = Date.UTC(2026, 11, 25, 14, 0, 0);
    const completed = created + 12_000;
    const step = decodeAgyStepMeta(
      makeAgyStepMetaBlob({
        createdMs: created,
        completedMs: completed,
        enumId: 1535,
        input: 500,
        output: 200,
        cacheWrite: 100,
        cacheRead: 4000,
        thought: 120,
        responseId: 'resp-xyz',
      }),
    );
    expect(step.createdAtMs).toBe(created);
    expect(step.completedAtMs).toBe(completed);
    expect(step.usage).toEqual({
      modelEnum: 1535,
      inputUncached: 500,
      outputTotal: 200,
      cacheWrite: 100,
      cacheRead: 4000,
      responseId: 'resp-xyz',
      thoughtTokens: 120,
    });
  });

  it('filters synthetic, mock, fake, and unknown models', () => {
    expect(isExcludedModel('<synthetic>')).toBe(true);
    expect(isExcludedModel('mock-model')).toBe(true);
    expect(isExcludedModel('fake-gpt')).toBe(true);
    expect(isExcludedModel('unknown')).toBe(true);
    expect(isExcludedModel('claude-opus-5-5')).toBe(false);
    expect(isExcludedModel('deepseek-demo')).toBe(false);
  });
});

describe('Claude Code & Codex parsers (edge cases)', () => {
  it('parses Claude JSONL with fast pre-filter, mid-line assistant type, and excluded models', () => {
    const lines = [
      JSON.stringify({ type: 'file-history-snapshot', payload: 'A'.repeat(2000) }),
      JSON.stringify({ type: 'api-request-blob', usage: { input_tokens: 999999 } }),
      JSON.stringify({ type: 'progress', usage: { input_tokens: 999999 } }),
      // "type":"assistant" placed at the END of the JSON object (mid/end-of-line check!)
      JSON.stringify({
        uuid: 'u-1',
        timestamp: '2026-12-25T10:00:00.000Z',
        message: {
          id: 'msg_01',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 100, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200, output_tokens: 50 },
        },
        type: 'assistant',
      }),
      // <synthetic> must be skipped
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-25T10:01:00.000Z',
        message: { id: 'msg_syn', model: '<synthetic>', usage: { input_tokens: 10, output_tokens: 10 } },
      }),
      // Large user message with base64 image still yields timestamp for Active Session Time
      `{"type":"user","content":"data:image/png;base64,${'B'.repeat(4000)}","timestamp":"2026-12-25T10:05:00.000Z"}`,
    ].join('\n') + '\n';

    const r = parseClaudeJsonlChunk(
      Buffer.from(lines, 'utf8'),
      0,
      { sessionId: 'sess-1', ownId: 'sess-1', isSubagent: false, fallbackTsMs: Date.UTC(2026, 11, 25) },
      'UTC',
    );
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].dedupKey).toBe('claude:msg_01');
    expect(r.calls[0].inUncached).toBe(100);
    expect(r.calls[0].cacheRead).toBe(5000);
    expect(r.calls[0].cacheWrite).toBe(200);
    expect(r.calls[0].outputTotal).toBe(50);
    expect(r.events.length).toBe(3); // assistant msg_01 + synthetic ts + user ts
  });

  it('parses Claude stats-cache.json with fallback localMidnightEnd when countedBefore missing', () => {
    const cache = parseClaudeStatsCache(
      JSON.stringify({
        lastComputedDate: '2026-12-20',
        totalSessions: 42,
        modelUsage: {
          'claude-opus-5-5': { inputTokens: 1000, outputTokens: 500, cacheReadInputTokens: 9000, cacheCreationInputTokens: 200 },
          '<synthetic>': { inputTokens: 99, outputTokens: 99 },
        },
        dailyActivity: [{ date: '2026-12-20', sessionCount: 3, messageCount: 20 }],
        dailyModelTokens: [{ date: '2026-12-20', tokensByModel: { 'claude-opus-5-5': 10700, 'mock-x': 500 } }],
        hourCounts: { '14': 7 },
      }),
      'UTC',
    );
    expect(cache).not.toBeNull();
    expect(cache!.countedBeforeMs).toBe(Date.UTC(2026, 11, 21, 0, 0, 0));
    expect(Object.keys(cache!.modelUsage)).toEqual(['claude-opus-5-5']);
    expect(cache!.hourCounts[14]).toBe(7);
  });

  it('parses Codex legacy token_count skipping fake {in:0,out:0,total:950000}, dupes, second session_meta, and clamping reasoning', () => {
    const threadId = '11111111-1111-4111-8111-111111111111';
    const parentId = '22222222-2222-4222-8222-222222222222';
    const filePath = `/tmp/rollout-2026-12-25T10-00-00-${threadId}.jsonl`;

    const lines = [
      // First session_meta: child subagent
      JSON.stringify({
        timestamp: '2026-12-25T10:00:00Z',
        type: 'session_meta',
        payload: { id: threadId, source: { subagent: { thread_spawn: { parent_thread_id: parentId } } } },
      }),
      // Second session_meta (parent echoed in subagent rollout) — MUST be ignored!
      JSON.stringify({
        timestamp: '2026-12-25T10:00:01Z',
        type: 'session_meta',
        payload: { id: parentId, source: 'cli' },
      }),
      JSON.stringify({ timestamp: '2026-12-25T10:00:02Z', type: 'turn_context', payload: { model: 'gpt-6-demo' } }),
      // info === null skipped
      JSON.stringify({ timestamp: '2026-12-25T10:00:03Z', type: 'event_msg', payload: { type: 'token_count', info: null } }),
      // First real total_token_usage (reasoning 101 > output 100 -> clamped to 100)
      JSON.stringify({
        timestamp: '2026-12-25T10:01:00Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, reasoning_output_tokens: 101 },
          },
        },
      }),
      // Exact duplicate -> skipped
      JSON.stringify({
        timestamp: '2026-12-25T10:01:01Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, reasoning_output_tokens: 101 },
          },
        },
      }),
      // Fake placeholder {in:0, out:0, total:950000} -> skipped
      JSON.stringify({
        timestamp: '2026-12-25T10:01:02Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 950000 } },
        },
      }),
      // Second cumulative tick -> delta = +500 in (+400 cached), +50 out (+20 reasoning)
      JSON.stringify({
        timestamp: '2026-12-25T10:02:00Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1500, cached_input_tokens: 1200, output_tokens: 150, reasoning_output_tokens: 121 },
          },
        },
      }),
      // Compaction reset (cur < prev) -> uses last_token_usage
      JSON.stringify({
        timestamp: '2026-12-25T10:03:00Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 400, cached_input_tokens: 300, output_tokens: 40, reasoning_output_tokens: 10 },
            last_token_usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 30, reasoning_output_tokens: 10 },
          },
        },
      }),
    ].join('\n') + '\n';

    const r = parseCodexRolloutChunk(
      Buffer.from(lines, 'utf8'),
      0,
      initialCodexFileState(filePath),
      { filePath, fallbackTsMs: Date.UTC(2026, 11, 25) },
      'UTC',
    );
    expect(r.state.threadId).toBe(threadId);
    expect(r.state.isBuiltinSub).toBe(true);
    expect(r.state.parentNativeId).toBe(parentId);
    expect(r.calls).toHaveLength(3);
    // Call 1: in_uncached = 1000-800=200, cr=800, out=100, thought=min(101,100)=100
    expect(r.calls[0]).toMatchObject({ inUncached: 200, cacheRead: 800, outputTotal: 100, reasoningThought: 100 });
    // Call 2: delta in=500, cr=400 -> inUncached=100, out=50, thought=20
    expect(r.calls[1]).toMatchObject({ inUncached: 100, cacheRead: 400, outputTotal: 50, reasoningThought: 20 });
    // Call 3: compaction fallback -> last_token_usage (inUncached=100, cr=200, out=30, thought=10)
    expect(r.calls[2]).toMatchObject({ inUncached: 100, cacheRead: 200, outputTotal: 30, reasoningThought: 10 });
  });

  it('parses Antigravity journal result.usage and tracks sessionId & model', () => {
    const convId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const lines = [
      JSON.stringify({
        s: 1,
        t: Date.UTC(2026, 11, 25, 12, 0, 0),
        d: 'a',
        m: {
          result: {
            sessionId: convId,
            configOptions: [
              { id: 'model', currentValue: 'gemini-4-neon' },
              { id: 'thought_level', currentValue: 'xhigh' },
            ],
          },
        },
      }),
      JSON.stringify({
        s: 2,
        t: Date.UTC(2026, 11, 25, 12, 1, 0),
        d: 'a',
        m: {
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 8000, cachedWriteTokens: 0, thoughtTokens: 150 },
          },
        },
      }),
    ].join('\n') + '\n';

    const r = parseAgyJournalChunk(Buffer.from(lines, 'utf8'), 0, initialAgyJournalState(), 'UTC');
    expect(r.state.convId).toBe(convId);
    expect(r.state.modelBase).toBe('gemini-4-neon');
    expect(r.state.thoughtLevel).toBe('xhigh');
    expect(r.state.inUncached).toBe(1000);
    expect(r.state.cacheRead).toBe(8000);
    expect(r.state.outputTotal).toBe(200);
    expect(r.state.reasoningThought).toBe(150);
  });
});

// ---------- End-to-end indexer + eternal persistence + cross-harness trees + HTTP API ----------

describe('stats indexer, eternal SQLite, cross-harness subagents, and HTTP API', () => {
  it('merges all 3 harnesses, deduplicates across files/rewinds, resolves QED subagent trees, and survives DB rewind', async () => {
    const root = makeTmpDir();
    const paths: StatsPaths = {
      qedHome: path.join(root, '.qed'),
      claudeHome: path.join(root, '.claude'),
      codexHome: path.join(root, '.codex'),
      userHome: path.join(root, 'user'),
      timeZone: 'UTC',
    };
    const nowMs = Date.UTC(2026, 11, 26, 15, 0, 0);

    // 1. Claude: stats-cache.json up to 2026-12-23 + fresh post-seam JSONL + streaming dupe & fork-subagent dupe
    fs.mkdirSync(path.join(paths.claudeHome, 'projects', 'demo-proj', 'cl-parent', 'subagents'), { recursive: true });
    fs.writeFileSync(
      path.join(paths.claudeHome, 'stats-cache.json'),
      JSON.stringify({
        lastComputedDate: '2026-12-23',
        countedBefore: '2026-12-24T00:00:00.000Z',
        totalSessions: 10,
        modelUsage: {
          'claude-opus-5-5': { inputTokens: 1000, outputTokens: 500, cacheReadInputTokens: 8500, cacheCreationInputTokens: 0 },
        },
        dailyActivity: [{ date: '2026-12-23', sessionCount: 2, messageCount: 10 }],
        dailyModelTokens: [{ date: '2026-12-23', tokensByModel: { 'claude-opus-5-5': 10000 } }],
        hourCounts: { '10': 10 },
      }),
    );
    // Pre-seam Claude session (already counted in stats-cache.json — must NOT double-count tokens or sessions in 'all')
    fs.writeFileSync(
      path.join(paths.claudeHome, 'projects', 'demo-proj', 'cl-pre.jsonl'),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-23T23:55:00.000Z',
        message: { id: 'msg_pre', model: 'claude-opus-5-5', usage: { input_tokens: 999, output_tokens: 1 } },
      }) + '\n',
    );
    // Post-seam main Claude JSONL: streaming dupe after seam + shared proxy model deepseek-shared
    fs.writeFileSync(
      path.join(paths.claudeHome, 'projects', 'demo-proj', 'cl-parent.jsonl'),
      [
        // Post-seam streaming chunk 1 (smaller tokens, earlier ts)
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-25T11:00:00.000Z',
          message: { id: 'msg_stream', model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 5 } },
        }),
        // Post-seam streaming chunk 2 (larger tokens, later ts -> keep max tokens + min ts!)
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-25T11:00:05.000Z',
          message: { id: 'msg_stream', model: 'claude-opus-5-5', usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 50, output_tokens: 150 } },
        }),
        // Shared proxy model run via Claude Code
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-26T12:00:00.000Z',
          message: { id: 'msg_proxy', model: 'deepseek-shared', usage: { input_tokens: 200, cache_read_input_tokens: 800, cache_creation_input_tokens: 0, output_tokens: 100 } },
        }),
      ].join('\n') + '\n',
    );
    // Fork subagent repeating msg_stream with smaller tokens + its own unique call
    fs.writeFileSync(
      path.join(paths.claudeHome, 'projects', 'demo-proj', 'cl-parent', 'subagents', 'agent-sub1.jsonl'),
      [
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-25T11:00:02.000Z',
          message: { id: 'msg_stream', model: 'claude-opus-5-5', usage: { input_tokens: 0, output_tokens: 1 } },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-25T11:02:00.000Z',
          message: { id: 'msg_sub_only', model: 'claude-opus-5-5', usage: { input_tokens: 50, cache_read_input_tokens: 450, cache_creation_input_tokens: 0, output_tokens: 50 } },
        }),
      ].join('\n') + '\n',
    );

    // 2. Codex: QED child rollout + rewind branch repeating the same response_id (0 double counting!) + shared model deepseek-shared
    const cxChildThread = '33333333-3333-4333-8333-333333333333';
    const cxBranchUuid = '44444444-4444-4444-8444-444444444444';
    const cxDir = path.join(paths.codexHome, 'sessions', '2026', '12', '26');
    fs.mkdirSync(cxDir, { recursive: true });
    const cxLine1 = JSON.stringify({ timestamp: '2026-12-26T13:00:00Z', type: 'session_meta', payload: { id: cxChildThread, source: 'cli' } });
    const cxResp1 = JSON.stringify({
      timestamp: '2026-12-26T13:01:00Z',
      type: 'token_usage_record',
      payload: {
        response_id: 'cx-resp-1',
        model: 'deepseek-shared',
        usage: { input_tokens: 10000, cached_input_tokens: 9000, output_tokens: 500, reasoning_output_tokens: 200 },
      },
    });
    const cxResp2 = JSON.stringify({
      timestamp: '2026-12-26T13:02:00Z',
      type: 'token_usage_record',
      payload: {
        response_id: 'cx-resp-2',
        model: 'deepseek-shared',
        usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 300, reasoning_output_tokens: 100 },
      },
    });
    fs.writeFileSync(path.join(cxDir, `rollout-2026-12-26T13-00-00-${cxChildThread}.jsonl`), [cxLine1, cxResp1].join('\n') + '\n');
    // Rewind branch includes cx-resp-1 again + adds cx-resp-2
    fs.writeFileSync(
      path.join(cxDir, `rollout-2026-12-26T13-01-30-${cxChildThread}_${cxBranchUuid}.jsonl`),
      [cxLine1, cxResp1, cxResp2].join('\n') + '\n',
    );

    // 3. Antigravity: root parent conversation in agy-main + a deleted-db conversation recovered via journal + summary DB ignored
    const agyRootConv = '55555555-5555-4555-8555-555555555555';
    const agyRootQedId = '66666666-6666-4666-8666-666666666666';
    const agyDeletedConv = '77777777-7777-4777-8777-777777777777';
    const agyMainConvDir = path.join(paths.qedHome, 'agy-main', '.gemini', 'antigravity-cli', 'conversations');
    const agyMainDb = path.join(agyMainConvDir, `${agyRootConv}.db`);
    createSyntheticAgyDb(
      agyMainDb,
      agyRootConv,
      [
        makeAgyGenMetaBlob({ enumId: 1535, slug: 'gemini-4-neon', displayName: 'Gemini 4 Neon (XHigh)' }),
        makeAgyGenMetaBlob({ enumId: 1535, displayName: 'Gemini Neon (XHigh)' }),
      ],
      [
        {
          idx: 0,
          meta: makeAgyStepMetaBlob({
            createdMs: Date.UTC(2026, 11, 26, 12, 50, 0),
            completedMs: Date.UTC(2026, 11, 26, 13, 10, 0), // 20-min uninterrupted autonomous step
            enumId: 1535,
            input: 400,
            output: 100,
            cacheRead: 3500,
            thought: 40,
            responseId: 'agy-r1',
          }),
        },
        {
          idx: 1,
          meta: makeAgyStepMetaBlob({
            createdMs: Date.UTC(2026, 11, 26, 13, 15, 0),
            completedMs: Date.UTC(2026, 11, 26, 13, 16, 0),
            enumId: 1535,
            input: 300,
            output: 100,
            cacheRead: 2600,
            thought: 50,
            responseId: 'agy-r2',
          }),
        },
      ],
    );
    // conversation_summaries.db without trajectory_meta must be cleanly ignored
    const sumDb = new DatabaseSync(path.join(agyMainConvDir, 'conversation_summaries.db'));
    sumDb.exec('CREATE TABLE summaries (id TEXT PRIMARY KEY);');
    sumDb.close();

    // Journal for agyRootQedId (links QED session id -> agyRootConv) + journal for deleted agyDeletedConv
    const agyJournalDir = path.join(paths.qedHome, 'agy-main', 'journal');
    fs.mkdirSync(agyJournalDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyJournalDir, `${agyRootQedId}.jsonl`),
      JSON.stringify({ s: 1, t: Date.UTC(2026, 11, 26, 12, 50, 0), d: 'a', m: { result: { sessionId: agyRootConv } } }) + '\n',
    );
    fs.writeFileSync(
      path.join(agyJournalDir, 'deleted-profile-sub.jsonl'),
      [
        JSON.stringify({
          s: 1,
          t: Date.UTC(2026, 11, 24, 14, 0, 0),
          d: 'a',
          m: {
            result: {
              sessionId: agyDeletedConv,
              configOptions: [
                { id: 'model', currentValue: 'gemini-4-neon' },
                { id: 'thought_level', currentValue: 'xhigh' },
              ],
            },
          },
        }),
        JSON.stringify({
          s: 2,
          t: Date.UTC(2026, 11, 24, 14, 1, 0),
          d: 'a',
          m: {
            result: {
              stopReason: 'end_turn',
              usage: { inputTokens: 200, outputTokens: 100, cachedReadTokens: 700, cachedWriteTokens: 0, thoughtTokens: 30 },
            },
          },
        }),
      ].join('\n') + '\n',
    );

    // 4. QED cross-harness subagent metadata: agyRootQedId spawned Codex child cxChildThread!
    const subDir = path.join(paths.qedHome, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(
      path.join(subDir, `${agyRootQedId}.json`),
      JSON.stringify({
        v: 1,
        parent: agyRootQedId,
        children: [
          {
            parent: agyRootQedId,
            agent: { id: 'qed-child-codex-1', program: 'codex', state: 'ended', started: '2026-12-26T13:00:00Z' },
            codex_thread: cxChildThread,
            cwd: root,
            updated: '2026-12-26T13:02:00Z',
          },
        ],
      }),
    );

    // Run pass 1
    const db = openStatsDb(statsDbPath(paths.qedHome));
    try {
      const r1 = await runIndexPass(db, paths);
      expect(r1.changed).toBe(true);

      const all = queryStats(db, { period: 'all', harness: 'all', indexing: false, nowMs, timeZone: 'UTC' });

      // Claude all-time: 10000 (stats-cache) + 1200 (msg_stream max) + 1100 (msg_proxy) + 550 (msg_sub_only) = 12850
      const claudeH = all.harnesses.find((h) => h.harness === 'claude')!;
      expect(claudeH.tokens.total).toBe(12850);
      expect(claudeH.user_sessions).toBe(11); // 10 baseline + 1 post-seam main session (builtin subagent excluded!)

      // Codex all-time: cx-resp-1 (10500) + cx-resp-2 (5300) = 15800 (no double count from rewind branch!)
      const codexH = all.harnesses.find((h) => h.harness === 'codex')!;
      expect(codexH.tokens.total).toBe(15800);
      expect(codexH.tokens.cache_read).toBe(13000);
      expect(codexH.tokens.input_uncached).toBe(2000);
      expect(codexH.tokens.output_total).toBe(800);
      expect(codexH.tokens.reasoning_thought).toBe(300);
      // Codex thread was a QED subagent -> excluded from user_sessions!
      expect(codexH.user_sessions).toBe(0);
      expect(codexH.qed_subagents).toBe(1);

      // Antigravity all-time: agy-r1 (4000) + agy-r2 (3000) + agyDeletedConv journal fallback (1000) = 8000
      const agyH = all.harnesses.find((h) => h.harness === 'antigravity')!;
      expect(agyH.tokens.total).toBe(8000);
      expect(agyH.user_sessions).toBe(2);
      // Active session time for agyRootConv: 20 min step + 5 min gap + 1 min step = 26 min
      expect(agyH.longest_active_ms).toBe(26 * 60_000);

      // Total tokens across all 3 harnesses: 0 double counting of QED child!
      expect(all.tokens.total).toBe(12850 + 15800 + 8000);

      // Heaviest session: 'single' = agyRootConv (7000); 'tree' = agyRootConv (7000) + Codex QED child (15800) = 22800!
      expect(all.heaviest.single.total).toMatchObject({ harness: 'antigravity', value: 7000, own: 7000, children: 0 });
      expect(all.heaviest.tree.total).toMatchObject({ harness: 'antigravity', value: 22800, own: 7000, children: 1 });

      // Canonical model merging: deepseek-shared has BOTH Claude + Codex badges; Gemini Neon duplicates merged into one row!
      const dsModel = all.models.find((m) => m.model === 'deepseek-shared');
      expect(dsModel?.harnesses).toEqual(['claude', 'codex']);
      expect(dsModel?.tokens.total).toBe(1100 + 15800);
      const neonModels = all.models.filter((m) => m.model.includes('neon'));
      expect(neonModels).toHaveLength(1);
      expect(neonModels[0].model).toBe('gemini-4-neon-xhigh');

      // Combined streak: Dec 23 (Claude), Dec 24 (Agy journal), Dec 25 (Claude), Dec 26 (all) -> 4 days!
      expect(all.streak.current).toBe(4);
      expect(all.streak.active_today).toBe(true);

      // Eternal DB survival test: simulate RevertToCascadeStep deleting step idx=1 from agyMainDb!
      const rawAgy = new DatabaseSync(agyMainDb);
      rawAgy.exec('DELETE FROM steps WHERE idx = 1;');
      rawAgy.close();
      // Bump mtime so indexer rescans the truncated DB
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(agyMainDb, future, future);

      await runIndexPass(db, paths);
      const afterRewind = queryStats(db, { period: 'all', harness: 'antigravity', indexing: false, nowMs, timeZone: 'UTC' });
      // Eternal llm_calls must still retain agy-r2 (8000 tokens total, zero loss!)
      expect(afterRewind.tokens.total).toBe(8000);

      const summary = queryStatsSummary(db, { indexing: false, nowMs, timeZone: 'UTC' });
      expect(summary.streak_current).toBe(4);
      expect(summary.active_today).toBe(true);
    } finally {
      db.close();
    }

    // 5. Full HTTP + background worker integration test via startServer
    const srv = await startServer({
      root: null,
      port: 0,
      staticDir: null,
      settingsFile: path.join(paths.qedHome, 'settings.json'),
      statsPaths: paths,
      log: () => undefined,
    });
    try {
      const sumRes = await fetch(`${srv.url}/api/stats/summary`);
      expect(sumRes.status).toBe(200);
      const sumJson = (await sumRes.json()) as { streak_current: number; indexing: boolean };
      expect(typeof sumJson.streak_current).toBe('number');

      const statsRes = await fetch(`${srv.url}/api/stats?period=all&harness=all`);
      expect(statsRes.status).toBe(200);
      const statsJson = (await statsRes.json()) as { tokens: { total: number }; harnesses: Array<{ harness: string }> };
      expect(statsJson.tokens.total).toBe(12850 + 15800 + 8000);
      expect(statsJson.harnesses.map((h) => h.harness)).toEqual(['claude', 'codex', 'antigravity']);

      const badPeriod = await fetch(`${srv.url}/api/stats?period=bad`);
      expect(badPeriod.status).toBe(400);

      const badHarness = await fetch(`${srv.url}/api/stats?harness=invalid`);
      expect(badHarness.status).toBe(400);
    } finally {
      await srv.close();
    }
  });
});
