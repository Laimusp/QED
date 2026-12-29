/**
 * Incremental background indexer for `<QED_HOME>/stats.sqlite` (T-401).
 * Scans Claude Code, Codex, Antigravity (all 5 `.db` roots + `agy-main/journal`), and QED cross-harness
 * subagent metadata incrementally, yielding between batches so live API queries answer without waiting.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { findCodexStateDb } from '../../shared/journal.js';
import {
  codexFileKey,
  initialAgyJournalState,
  initialCodexFileState,
  parseAgyDbIncremental,
  parseAgyJournalChunk,
  parseClaudeJsonlChunk,
  parseClaudeStatsCache,
  parseCodexRolloutChunk,
  type AgyJournalState,
  type ClaudeBaseline,
  type CodexFileState,
  type ParsedCall,
} from './parsers.js';
import { isExcludedModel, normalizeAgyModelName, preferAgySlug } from './proto.js';
import { computeActiveDelta, localDayHour } from './time.js';

export interface StatsPaths {
  qedHome: string;
  claudeHome: string;
  codexHome: string;
  /** Additional isolated Claude Code account homes (`<QED_HOME>/accounts/claude/<id>`, T-418). */
  claudeHomes?: string[];
  /** Additional isolated Codex account homes (`<QED_HOME>/accounts/codex/<id>`, T-418). */
  codexHomes?: string[];
  userHome: string;
  timeZone?: string;
}

export interface IndexResult {
  changed: boolean;
  scannedFiles: number;
  updatedFiles: number;
}

const READ_CHUNK_BYTES = 16 * 1024 * 1024;
const BATCH_YIELD_EVERY = 12;

const yieldTick = (): Promise<void> => new Promise((r) => setImmediate(r));

function safeStat(filePath: string): fs.Stats | null {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

function safeReaddir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function readJsonObj(filePath: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readJsonArr(filePath: string): unknown[] | null {
  try {
    const v = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function readSlice(filePath: string, offset: number, length: number): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let got = 0;
    while (got < length) {
      const n = fs.readSync(fd, buf, got, length - got, offset + got);
      if (n <= 0) break;
      got += n;
    }
    return got === length ? buf : buf.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

interface SourceRow {
  path: string;
  size: number;
  mtime_ms: number;
  byte_offset: number;
  last_step_idx: number;
  last_total_json: string | null;
}

interface SessionPatch {
  harness: 'claude' | 'codex' | 'antigravity';
  sessionId: string;
  parentNativeId?: string | null;
  isBuiltinSub?: boolean;
  events: Array<[number, number]>;
  activeDays: Set<string>;
  firstTsMs: number | null;
  lastTsMs: number | null;
}

class StatsStatements {
  readonly getSource;
  readonly upsertSource;
  readonly upsertClaudeCall;
  readonly upsertGenericCall;
  readonly deleteCodexLegacy;
  readonly getSession;
  readonly upsertSession;
  readonly upsertEnum;
  readonly getEnums;
  readonly upsertAgyJournal;
  readonly upsertQedLink;

  constructor(private readonly db: DatabaseSync) {
    this.getSource = db.prepare(
      'SELECT path, size, mtime_ms, byte_offset, last_step_idx, last_total_json FROM sources WHERE path = ?',
    );
    this.upsertSource = db.prepare(`
      INSERT INTO sources (path, harness, kind, size, mtime_ms, byte_offset, last_step_idx, last_total_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        size = excluded.size,
        mtime_ms = excluded.mtime_ms,
        byte_offset = excluded.byte_offset,
        last_step_idx = excluded.last_step_idx,
        last_total_json = excluded.last_total_json,
        updated_at = excluded.updated_at
    `);
    // Claude global dedup by message.id: MAX(total tokens), MIN(ts_ms), prefer non-subagent.
    this.upsertClaudeCall = db.prepare(`
      INSERT INTO llm_calls (
        dedup_key, harness, session_id, own_id, is_subagent, model,
        ts_ms, local_day, local_hour,
        in_uncached, cache_read, cache_write, output_total, reasoning_thought
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(dedup_key) DO UPDATE SET
        session_id = CASE WHEN excluded.is_subagent = 0 AND llm_calls.is_subagent = 1 THEN excluded.session_id ELSE llm_calls.session_id END,
        own_id = CASE WHEN excluded.is_subagent = 0 AND llm_calls.is_subagent = 1 THEN excluded.own_id ELSE llm_calls.own_id END,
        is_subagent = MIN(llm_calls.is_subagent, excluded.is_subagent),
        model = CASE
          WHEN (excluded.in_uncached + excluded.cache_read + excluded.cache_write + excluded.output_total)
             > (llm_calls.in_uncached + llm_calls.cache_read + llm_calls.cache_write + llm_calls.output_total)
          THEN excluded.model ELSE llm_calls.model END,
        ts_ms = CASE WHEN excluded.ts_ms < llm_calls.ts_ms THEN excluded.ts_ms ELSE llm_calls.ts_ms END,
        local_day = CASE WHEN excluded.ts_ms < llm_calls.ts_ms THEN excluded.local_day ELSE llm_calls.local_day END,
        local_hour = CASE WHEN excluded.ts_ms < llm_calls.ts_ms THEN excluded.local_hour ELSE llm_calls.local_hour END,
        in_uncached = CASE
          WHEN (excluded.in_uncached + excluded.cache_read + excluded.cache_write + excluded.output_total)
             > (llm_calls.in_uncached + llm_calls.cache_read + llm_calls.cache_write + llm_calls.output_total)
          THEN excluded.in_uncached ELSE llm_calls.in_uncached END,
        cache_read = CASE
          WHEN (excluded.in_uncached + excluded.cache_read + excluded.cache_write + excluded.output_total)
             > (llm_calls.in_uncached + llm_calls.cache_read + llm_calls.cache_write + llm_calls.output_total)
          THEN excluded.cache_read ELSE llm_calls.cache_read END,
        cache_write = CASE
          WHEN (excluded.in_uncached + excluded.cache_read + excluded.cache_write + excluded.output_total)
             > (llm_calls.in_uncached + llm_calls.cache_read + llm_calls.cache_write + llm_calls.output_total)
          THEN excluded.cache_write ELSE llm_calls.cache_write END,
        output_total = CASE
          WHEN (excluded.in_uncached + excluded.cache_read + excluded.cache_write + excluded.output_total)
             > (llm_calls.in_uncached + llm_calls.cache_read + llm_calls.cache_write + llm_calls.output_total)
          THEN excluded.output_total ELSE llm_calls.output_total END
    `);
    // Codex & Antigravity: eternal append-only by response_id, upgrade only if higher total (never lose data on rewind).
    this.upsertGenericCall = db.prepare(`
      INSERT INTO llm_calls (
        dedup_key, harness, session_id, own_id, is_subagent, model,
        ts_ms, local_day, local_hour,
        in_uncached, cache_read, cache_write, output_total, reasoning_thought
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(dedup_key) DO UPDATE SET
        model = CASE WHEN llm_calls.model = 'other' AND excluded.model != 'other' THEN excluded.model ELSE llm_calls.model END,
        in_uncached = CASE
          WHEN (excluded.in_uncached + excluded.cache_read + excluded.cache_write + excluded.output_total)
             > (llm_calls.in_uncached + llm_calls.cache_read + llm_calls.cache_write + llm_calls.output_total)
          THEN excluded.in_uncached ELSE llm_calls.in_uncached END,
        cache_read = CASE
          WHEN (excluded.in_uncached + excluded.cache_read + excluded.cache_write + excluded.output_total)
             > (llm_calls.in_uncached + llm_calls.cache_read + llm_calls.cache_write + llm_calls.output_total)
          THEN excluded.cache_read ELSE llm_calls.cache_read END,
        cache_write = CASE
          WHEN (excluded.in_uncached + excluded.cache_read + excluded.cache_write + excluded.output_total)
             > (llm_calls.in_uncached + llm_calls.cache_read + llm_calls.cache_write + llm_calls.output_total)
          THEN excluded.cache_write ELSE llm_calls.cache_write END,
        output_total = CASE
          WHEN (excluded.in_uncached + excluded.cache_read + excluded.cache_write + excluded.output_total)
             > (llm_calls.in_uncached + llm_calls.cache_read + llm_calls.cache_write + llm_calls.output_total)
          THEN excluded.output_total ELSE llm_calls.output_total END,
        reasoning_thought = CASE
          WHEN (excluded.in_uncached + excluded.cache_read + excluded.cache_write + excluded.output_total)
             > (llm_calls.in_uncached + llm_calls.cache_read + llm_calls.cache_write + llm_calls.output_total)
          THEN excluded.reasoning_thought ELSE llm_calls.reasoning_thought END
    `);
    this.deleteCodexLegacy = db.prepare("DELETE FROM llm_calls WHERE dedup_key LIKE ?");
    this.getSession = db.prepare(
      'SELECT session_key, parent_native_id, parent_qed_id, is_builtin_sub, is_qed_sub, first_ts_ms, last_ts_ms, first_day, first_hour, active_15m_ms, last_event_ts_ms, user_event_days_json FROM sessions WHERE session_key = ?',
    );
    this.upsertSession = db.prepare(`
      INSERT INTO sessions (
        session_key, harness, session_id, parent_native_id, parent_qed_id,
        is_builtin_sub, is_qed_sub, first_ts_ms, last_ts_ms, first_day, first_hour,
        active_15m_ms, last_event_ts_ms, user_event_days_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_key) DO UPDATE SET
        parent_native_id = COALESCE(excluded.parent_native_id, sessions.parent_native_id),
        parent_qed_id = COALESCE(excluded.parent_qed_id, sessions.parent_qed_id),
        is_builtin_sub = MAX(sessions.is_builtin_sub, excluded.is_builtin_sub),
        is_qed_sub = MAX(sessions.is_qed_sub, excluded.is_qed_sub),
        first_ts_ms = CASE
          WHEN sessions.first_ts_ms IS NULL THEN excluded.first_ts_ms
          WHEN excluded.first_ts_ms IS NULL THEN sessions.first_ts_ms
          WHEN excluded.first_ts_ms < sessions.first_ts_ms THEN excluded.first_ts_ms
          ELSE sessions.first_ts_ms END,
        last_ts_ms = CASE
          WHEN sessions.last_ts_ms IS NULL THEN excluded.last_ts_ms
          WHEN excluded.last_ts_ms IS NULL THEN sessions.last_ts_ms
          WHEN excluded.last_ts_ms > sessions.last_ts_ms THEN excluded.last_ts_ms
          ELSE sessions.last_ts_ms END,
        first_day = CASE
          WHEN sessions.first_ts_ms IS NULL THEN excluded.first_day
          WHEN excluded.first_ts_ms IS NOT NULL AND excluded.first_ts_ms < sessions.first_ts_ms THEN excluded.first_day
          ELSE sessions.first_day END,
        first_hour = CASE
          WHEN sessions.first_ts_ms IS NULL THEN excluded.first_hour
          WHEN excluded.first_ts_ms IS NOT NULL AND excluded.first_ts_ms < sessions.first_ts_ms THEN excluded.first_hour
          ELSE sessions.first_hour END,
        active_15m_ms = excluded.active_15m_ms,
        last_event_ts_ms = excluded.last_event_ts_ms,
        user_event_days_json = excluded.user_event_days_json
    `);
    this.upsertEnum = db.prepare(`
      INSERT INTO agy_model_enums (enum_id, slug, display_name) VALUES (?, ?, ?)
      ON CONFLICT(enum_id) DO UPDATE SET slug = excluded.slug, display_name = COALESCE(excluded.display_name, agy_model_enums.display_name)
    `);
    this.getEnums = db.prepare('SELECT enum_id, slug FROM agy_model_enums');
    this.upsertAgyJournal = db.prepare(`
      INSERT INTO agy_journal_totals (
        conv_id, model, first_ts_ms, last_ts_ms, local_day, local_hour,
        in_uncached, cache_read, cache_write, output_total, reasoning_thought
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conv_id) DO UPDATE SET
        model = CASE WHEN excluded.model != 'other' THEN excluded.model ELSE agy_journal_totals.model END,
        first_ts_ms = MIN(agy_journal_totals.first_ts_ms, excluded.first_ts_ms),
        last_ts_ms = MAX(agy_journal_totals.last_ts_ms, excluded.last_ts_ms),
        local_day = CASE WHEN excluded.first_ts_ms < agy_journal_totals.first_ts_ms THEN excluded.local_day ELSE agy_journal_totals.local_day END,
        local_hour = CASE WHEN excluded.first_ts_ms < agy_journal_totals.first_ts_ms THEN excluded.local_hour ELSE agy_journal_totals.local_hour END,
        in_uncached = MAX(agy_journal_totals.in_uncached, excluded.in_uncached),
        cache_read = MAX(agy_journal_totals.cache_read, excluded.cache_read),
        cache_write = MAX(agy_journal_totals.cache_write, excluded.cache_write),
        output_total = MAX(agy_journal_totals.output_total, excluded.output_total),
        reasoning_thought = MAX(agy_journal_totals.reasoning_thought, excluded.reasoning_thought)
    `);
    this.upsertQedLink = db.prepare(`
      INSERT INTO qed_session_links (qed_id, parent_qed_id, harness, native_id, is_qed_sub, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(qed_id) DO UPDATE SET
        parent_qed_id = COALESCE(excluded.parent_qed_id, qed_session_links.parent_qed_id),
        harness = COALESCE(excluded.harness, qed_session_links.harness),
        native_id = COALESCE(excluded.native_id, qed_session_links.native_id),
        is_qed_sub = MAX(qed_session_links.is_qed_sub, excluded.is_qed_sub),
        updated_at = excluded.updated_at
    `);
  }

  insertCalls(calls: readonly ParsedCall[]): void {
    for (const c of calls) {
      const stmt = c.harness === 'claude' ? this.upsertClaudeCall : this.upsertGenericCall;
      stmt.run(
        c.dedupKey,
        c.harness,
        c.sessionId,
        c.ownId,
        c.isSubagent ? 1 : 0,
        c.model,
        c.tsMs,
        c.localDay,
        c.localHour,
        c.inUncached,
        c.cacheRead,
        c.cacheWrite,
        c.outputTotal,
        c.reasoningThought,
      );
    }
  }

  applySessionPatch(patch: SessionPatch, timeZone?: string): void {
    const key = `${patch.harness}:${patch.sessionId}`;
    const prev = this.getSession.get(key) as
      | {
          parent_native_id: string | null;
          parent_qed_id: string | null;
          is_builtin_sub: number;
          is_qed_sub: number;
          first_ts_ms: number | null;
          last_ts_ms: number | null;
          first_day: string | null;
          first_hour: number | null;
          active_15m_ms: number;
          last_event_ts_ms: number | null;
          user_event_days_json: string | null;
        }
      | undefined;

    const prevDays = new Set<string>();
    if (prev?.user_event_days_json) {
      try {
        const arr = JSON.parse(prev.user_event_days_json) as unknown;
        if (Array.isArray(arr)) {
          for (const d of arr) if (typeof d === 'string') prevDays.add(d);
        }
      } catch {
        /* ignore */
      }
    }
    for (const d of patch.activeDays) prevDays.add(d);

    const delta = computeActiveDelta(patch.events, prev?.last_event_ts_ms ?? null);
    const activeMs = (prev?.active_15m_ms ?? 0) + delta.addedMs;
    const firstTs =
      patch.firstTsMs !== null && (prev?.first_ts_ms == null || patch.firstTsMs < prev.first_ts_ms)
        ? patch.firstTsMs
        : prev?.first_ts_ms ?? null;
    const lastTs =
      patch.lastTsMs !== null && (prev?.last_ts_ms == null || patch.lastTsMs > prev.last_ts_ms)
        ? patch.lastTsMs
        : prev?.last_ts_ms ?? null;
    const firstDH = firstTs !== null ? localDayHour(firstTs, timeZone) : null;

    this.upsertSession.run(
      key,
      patch.harness,
      patch.sessionId,
      patch.parentNativeId ?? prev?.parent_native_id ?? null,
      prev?.parent_qed_id ?? null,
      patch.isBuiltinSub ? 1 : prev?.is_builtin_sub ?? 0,
      prev?.is_qed_sub ?? 0,
      firstTs,
      lastTs,
      firstDH?.day ?? prev?.first_day ?? null,
      firstDH?.hour ?? prev?.first_hour ?? null,
      activeMs,
      delta.lastTs,
      prevDays.size ? JSON.stringify([...prevDays].sort()) : null,
    );
  }
}

function runTx(db: DatabaseSync, fn: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    fn();
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw e;
  }
}

// ---------- Discovery helpers ------------------------------------------------------------------

interface ClaudeFileEntry {
  filePath: string;
  sessionId: string;
  ownId: string;
  isSubagent: boolean;
  parentNativeId: string | null;
}

function discoverAccountSubdirs(qedHomeDir: string, agent: 'claude' | 'codex'): string[] {
  const root = path.join(qedHomeDir, 'accounts', agent);
  const out: string[] = [];
  for (const e of safeReaddir(root)) {
    if (!e.isDirectory() || e.name.startsWith('.staging-')) continue;
    out.push(path.join(root, e.name));
  }
  return out;
}

function uniqueRoots(dirs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of dirs) {
    if (!d) continue;
    const abs = path.resolve(d);
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(abs);
  }
  return out;
}

function discoverClaudeFiles(claudeHome: string): ClaudeFileEntry[] {
  const out: ClaudeFileEntry[] = [];
  const projectsDir = path.join(claudeHome, 'projects');
  for (const proj of safeReaddir(projectsDir)) {
    if (!proj.isDirectory()) continue;
    const projDir = path.join(projectsDir, proj.name);
    for (const entry of safeReaddir(projDir)) {
      const full = path.join(projDir, entry.name);
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const stem = entry.name.slice(0, -6);
        out.push({ filePath: full, sessionId: stem, ownId: stem, isSubagent: false, parentNativeId: null });
      } else if (entry.isDirectory() && entry.name !== 'rewound') {
        const subDir = path.join(full, 'subagents');
        for (const sub of safeReaddir(subDir)) {
          if (!sub.isFile() || !sub.name.endsWith('.jsonl')) continue;
          const ownId = sub.name.slice(0, -6);
          out.push({
            filePath: path.join(subDir, sub.name),
            sessionId: ownId,
            ownId,
            isSubagent: true,
            parentNativeId: entry.name,
          });
        }
      }
    }
  }
  return out;
}

function discoverCodexRollouts(codexHome: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    for (const e of safeReaddir(dir)) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'qed-rewound') continue;
        walk(p, depth + 1);
      } else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        out.push(p);
      }
    }
  };
  walk(path.join(codexHome, 'sessions'), 0);
  walk(path.join(codexHome, 'archived_sessions'), 0);
  // Sort chronologically by filename so original rollouts precede later rewind branches.
  out.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
  return out;
}

interface AgyRoot {
  convDir: string;
  brainDir: string;
}

/** All 5 Antigravity data roots. */
export function discoverAgyRoots(paths: StatsPaths): AgyRoot[] {
  const roots: AgyRoot[] = [];
  const add = (base: string) => {
    roots.push({
      convDir: path.join(base, 'conversations'),
      brainDir: path.join(base, 'brain'),
    });
  };
  // 1. <QED_HOME>/agy-main/.gemini/antigravity-cli
  add(path.join(paths.qedHome, 'agy-main', '.gemini', 'antigravity-cli'));
  // 2. <QED_HOME>/agy-sub/*/.gemini/antigravity-cli
  const agySubRoot = path.join(paths.qedHome, 'agy-sub');
  for (const e of safeReaddir(agySubRoot)) {
    if (e.isDirectory()) add(path.join(agySubRoot, e.name, '.gemini', 'antigravity-cli'));
  }
  // 3. <QED_HOME>/agy-profile/.gemini/antigravity-cli
  add(path.join(paths.qedHome, 'agy-profile', '.gemini', 'antigravity-cli'));
  // 4. ~/.gemini/antigravity-cli
  add(path.join(paths.userHome, '.gemini', 'antigravity-cli'));
  // 5. ~/.gemini/antigravity
  add(path.join(paths.userHome, '.gemini', 'antigravity'));
  return roots;
}

function discoverAgyDbs(roots: readonly AgyRoot[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of roots) {
    for (const e of safeReaddir(r.convDir)) {
      if (!e.isFile() || !e.name.endsWith('.db')) continue;
      if (e.name.toLowerCase() === 'conversation_summaries.db') continue;
      const full = path.join(r.convDir, e.name);
      const key = process.platform === 'win32' ? full.toLowerCase() : full;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(full);
      }
    }
  }
  return out;
}

// ---------- Main incremental indexing pass -----------------------------------------------------

/**
 * Runs one full incremental indexing pass across Claude Code, Codex, Antigravity, and QED subagents,
 * then updates materialized rollups when anything changed (or rollups are empty / timezone changed).
 */
export async function runIndexPass(
  db: DatabaseSync,
  paths: StatsPaths,
  shouldStop?: () => boolean,
): Promise<IndexResult> {
  const stmts = new StatsStatements(db);
  const now = Date.now();
  const tz = paths.timeZone;
  let scannedFiles = 0;
  let updatedFiles = 0;
  let changed = false;

  const stop = () => shouldStop?.() === true;

  // 1. Claude stats-cache.json baseline
  const cachePath = path.join(paths.claudeHome, 'stats-cache.json');
  const cacheStat = safeStat(cachePath);
  if (cacheStat) {
    scannedFiles++;
    const prev = stmts.getSource.get(cachePath) as SourceRow | undefined;
    if (!prev || prev.size !== cacheStat.size || prev.mtime_ms !== cacheStat.mtimeMs) {
      try {
        const text = fs.readFileSync(cachePath, 'utf8');
        const baseline = parseClaudeStatsCache(text, tz);
        if (baseline) {
          runTx(db, () => {
            db.prepare(`
              INSERT INTO historical_baseline (
                harness, counted_before_ms, last_computed_date, first_session_date, total_sessions,
                model_usage_json, daily_activity_json, daily_model_tokens_json, hour_counts_json, updated_at
              ) VALUES ('claude', ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(harness) DO UPDATE SET
                counted_before_ms = excluded.counted_before_ms,
                last_computed_date = excluded.last_computed_date,
                first_session_date = excluded.first_session_date,
                total_sessions = excluded.total_sessions,
                model_usage_json = excluded.model_usage_json,
                daily_activity_json = excluded.daily_activity_json,
                daily_model_tokens_json = excluded.daily_model_tokens_json,
                hour_counts_json = excluded.hour_counts_json,
                updated_at = excluded.updated_at
            `).run(
              baseline.countedBeforeMs,
              baseline.lastComputedDate,
              baseline.firstSessionDate,
              baseline.totalSessions,
              JSON.stringify(baseline.modelUsage),
              JSON.stringify(baseline.dailyActivity),
              JSON.stringify(baseline.dailyModelTokens),
              JSON.stringify(baseline.hourCounts),
              now,
            );
            stmts.upsertSource.run(cachePath, 'claude', 'stats-cache', cacheStat.size, cacheStat.mtimeMs, cacheStat.size, -1, null, now);
          });
          updatedFiles++;
          changed = true;
        }
      } catch {
        /* ignore unreadable stats-cache */
      }
    }
  }

  if (stop()) return { changed, scannedFiles, updatedFiles };

  // 2. Claude JSONL files (main + subagents) across system home and all isolated account dirs (T-418)
  const claudeRoots = uniqueRoots([
    paths.claudeHome,
    ...(paths.claudeHomes ?? []),
    ...discoverAccountSubdirs(paths.qedHome, 'claude'),
  ]);
  const claudeFiles: ClaudeFileEntry[] = [];
  const seenClaudeFile = new Set<string>();
  for (const root of claudeRoots) {
    for (const entry of discoverClaudeFiles(root)) {
      const k = process.platform === 'win32' ? entry.filePath.toLowerCase() : entry.filePath;
      if (seenClaudeFile.has(k)) continue;
      seenClaudeFile.add(k);
      claudeFiles.push(entry);
    }
  }
  for (let i = 0; i < claudeFiles.length; i++) {
    if (stop()) return { changed, scannedFiles, updatedFiles };
    if (i > 0 && i % BATCH_YIELD_EVERY === 0) await yieldTick();
    const f = claudeFiles[i];
    const st = safeStat(f.filePath);
    if (!st) continue;
    scannedFiles++;
    const prev = stmts.getSource.get(f.filePath) as SourceRow | undefined;
    if (prev && prev.size === st.size && prev.mtime_ms === st.mtimeMs) continue;

    let offset = prev && st.size >= prev.byte_offset ? prev.byte_offset : 0;
    const allCalls: ParsedCall[] = [];
    const allEvents: Array<[number, number]> = [];
    const allDays = new Set<string>();
    let firstTsMs: number | null = null;
    let lastTsMs: number | null = null;

    try {
      while (offset < st.size) {
        const len = Math.min(READ_CHUNK_BYTES, st.size - offset);
        const buf = readSlice(f.filePath, offset, len);
        if (!buf.length) break;
        const r = parseClaudeJsonlChunk(
          buf,
          offset,
          { sessionId: f.sessionId, ownId: f.ownId, isSubagent: f.isSubagent, fallbackTsMs: Math.round(st.mtimeMs) },
          tz,
        );
        for (const c of r.calls) allCalls.push(c);
        for (const ev of r.events) allEvents.push(ev);
        for (const d of r.activeDays) allDays.add(d);
        if (r.firstTsMs !== null && (firstTsMs === null || r.firstTsMs < firstTsMs)) firstTsMs = r.firstTsMs;
        if (r.lastTsMs !== null && (lastTsMs === null || r.lastTsMs > lastTsMs)) lastTsMs = r.lastTsMs;
        if (r.nextOffset <= offset) {
          // Single line larger than READ_CHUNK_BYTES without newline: advance past remaining bytes safely.
          if (offset + len >= st.size) break;
          offset += len;
        } else {
          offset = r.nextOffset;
        }
      }
      runTx(db, () => {
        if (allCalls.length) stmts.insertCalls(allCalls);
        if (allEvents.length || allDays.size || allCalls.length) {
          stmts.applySessionPatch(
            {
              harness: 'claude',
              sessionId: f.sessionId,
              parentNativeId: f.parentNativeId,
              isBuiltinSub: f.isSubagent,
              events: allEvents,
              activeDays: allDays,
              firstTsMs,
              lastTsMs,
            },
            tz,
          );
        }
        stmts.upsertSource.run(f.filePath, 'claude', f.isSubagent ? 'subagent-jsonl' : 'jsonl', st.size, st.mtimeMs, offset, -1, null, now);
      });
      updatedFiles++;
      changed = true;
    } catch {
      /* transient file lock / deletion */
    }
  }

  if (stop()) return { changed, scannedFiles, updatedFiles };

  // 3. Codex rollout JSONL files + thread_spawn_edges from state_*.sqlite across all account homes (T-418)
  const codexRoots = uniqueRoots([
    paths.codexHome,
    ...(paths.codexHomes ?? []),
    ...discoverAccountSubdirs(paths.qedHome, 'codex'),
  ]);
  const codexFiles: string[] = [];
  const seenCodexFile = new Set<string>();
  for (const root of codexRoots) {
    for (const f of discoverCodexRollouts(root)) {
      const k = process.platform === 'win32' ? f.toLowerCase() : f;
      if (seenCodexFile.has(k)) continue;
      seenCodexFile.add(k);
      codexFiles.push(f);
    }
  }
  codexFiles.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
  for (let i = 0; i < codexFiles.length; i++) {
    if (stop()) return { changed, scannedFiles, updatedFiles };
    if (i > 0 && i % BATCH_YIELD_EVERY === 0) await yieldTick();
    const filePath = codexFiles[i];
    const st = safeStat(filePath);
    if (!st) continue;
    scannedFiles++;
    const prev = stmts.getSource.get(filePath) as SourceRow | undefined;
    if (prev && prev.size === st.size && prev.mtime_ms === st.mtimeMs) continue;

    const reset = !prev || st.size < prev.byte_offset;
    let offset = reset ? 0 : prev.byte_offset;
    let state: CodexFileState = initialCodexFileState(filePath);
    if (!reset && prev?.last_total_json) {
      try {
        state = { ...state, ...(JSON.parse(prev.last_total_json) as Partial<CodexFileState>) };
      } catch {
        offset = 0;
      }
    }

    const allCalls: ParsedCall[] = [];
    const allEvents: Array<[number, number]> = [];
    const allDays = new Set<string>();
    let firstTsMs: number | null = null;
    let lastTsMs: number | null = null;
    let upgradedFromLegacy = false;

    try {
      while (offset < st.size) {
        const len = Math.min(READ_CHUNK_BYTES, st.size - offset);
        const buf = readSlice(filePath, offset, len);
        if (!buf.length) break;
        const r = parseCodexRolloutChunk(buf, offset, state, { filePath, fallbackTsMs: Math.round(st.mtimeMs) }, tz);
        state = r.state;
        if (r.upgradedFromLegacy) {
          upgradedFromLegacy = true;
          allCalls.length = 0;
        }
        for (const c of r.calls) allCalls.push(c);
        for (const ev of r.events) allEvents.push(ev);
        for (const d of r.activeDays) allDays.add(d);
        if (r.firstTsMs !== null && (firstTsMs === null || r.firstTsMs < firstTsMs)) firstTsMs = r.firstTsMs;
        if (r.lastTsMs !== null && (lastTsMs === null || r.lastTsMs > lastTsMs)) lastTsMs = r.lastTsMs;
        if (r.nextOffset <= offset) {
          if (offset + len >= st.size) break;
          offset += len;
        } else {
          offset = r.nextOffset;
        }
      }
      runTx(db, () => {
        if (upgradedFromLegacy) {
          stmts.deleteCodexLegacy.run(`codex:legacy:${codexFileKey(filePath)}:%`);
        }
        if (allCalls.length) stmts.insertCalls(allCalls);
        if (allEvents.length || allDays.size || allCalls.length) {
          stmts.applySessionPatch(
            {
              harness: 'codex',
              sessionId: state.threadId,
              parentNativeId: state.parentNativeId,
              isBuiltinSub: state.isBuiltinSub,
              events: allEvents,
              activeDays: allDays,
              firstTsMs,
              lastTsMs,
            },
            tz,
          );
        }
        stmts.upsertSource.run(
          filePath,
          'codex',
          'rollout',
          st.size,
          st.mtimeMs,
          offset,
          -1,
          JSON.stringify(state),
          now,
        );
      });
      updatedFiles++;
      changed = true;
    } catch {
      /* transient file lock / deletion */
    }
  }

  // Codex thread_spawn_edges (built-in subagents linkage) across every Codex home
  for (const cHome of codexRoots) {
    const codexStatePath = findCodexStateDb(cHome, 'state');
    if (codexStatePath) {
      const st = safeStat(codexStatePath);
      if (st) {
        scannedFiles++;
        const prev = stmts.getSource.get(codexStatePath) as SourceRow | undefined;
        if (!prev || prev.size !== st.size || prev.mtime_ms !== st.mtimeMs) {
          let cdb: DatabaseSync | null = null;
          try {
            cdb = new DatabaseSync(codexStatePath, { readOnly: true, timeout: 2000 });
            const hasTable = cdb
              .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'thread_spawn_edges'")
              .get();
            if (hasTable) {
              const edges = cdb
                .prepare('SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges')
                .all() as Array<{ parent_thread_id?: unknown; child_thread_id?: unknown }>;
              runTx(db, () => {
                const upd = db.prepare(
                  'UPDATE sessions SET parent_native_id = COALESCE(parent_native_id, ?), is_builtin_sub = 1 WHERE session_key = ?',
                );
                for (const e of edges) {
                  if (typeof e.parent_thread_id !== 'string' || typeof e.child_thread_id !== 'string') continue;
                  upd.run(e.parent_thread_id.toLowerCase(), `codex:${e.child_thread_id.toLowerCase()}`);
                }
                stmts.upsertSource.run(codexStatePath, 'codex', 'state-edges', st.size, st.mtimeMs, st.size, -1, null, now);
              });
              updatedFiles++;
              changed = true;
            }
          } catch {
            /* Codex may hold lock transiently */
          } finally {
            try {
              cdb?.close();
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
  }

  if (stop()) return { changed, scannedFiles, updatedFiles };

  // 4. Antigravity SQLite .db files (all 5 roots)
  const knownEnums = new Map<number, string>();
  for (const r of stmts.getEnums.all() as Array<{ enum_id: number; slug: string }>) {
    knownEnums.set(r.enum_id, r.slug);
  }

  const agyRoots = discoverAgyRoots(paths);
  const agyDbs = discoverAgyDbs(agyRoots);
  for (let i = 0; i < agyDbs.length; i++) {
    if (stop()) return { changed, scannedFiles, updatedFiles };
    if (i > 0 && i % BATCH_YIELD_EVERY === 0) await yieldTick();
    const dbPath = agyDbs[i];
    const st = safeStat(dbPath);
    if (!st) continue;
    scannedFiles++;
    const prev = stmts.getSource.get(dbPath) as SourceRow | undefined;
    // Also check sibling -wal file mtime/size so active SQLite WAL writes are picked up immediately!
    const walSt = safeStat(`${dbPath}-wal`);
    const combinedSize = st.size + (walSt?.size ?? 0);
    const combinedMtime = Math.max(st.mtimeMs, walSt?.mtimeMs ?? 0);
    if (prev && prev.size === combinedSize && prev.mtime_ms === combinedMtime) continue;

    const lastIdx = prev ? prev.last_step_idx : -1;
    const res = parseAgyDbIncremental(dbPath, lastIdx, knownEnums, Math.round(combinedMtime), tz);
    if (!res) continue;

    runTx(db, () => {
      for (const [enumId, info] of res.enumUpdates) {
        const merged = preferAgySlug(knownEnums.get(enumId) ?? null, info.slug, info.fromSlugField);
        knownEnums.set(enumId, merged);
        stmts.upsertEnum.run(enumId, merged, info.displayName);
      }
      if (res.calls.length) stmts.insertCalls(res.calls);
      if (res.events.length || res.activeDays.size || res.calls.length || res.isBuiltinSub) {
        stmts.applySessionPatch(
          {
            harness: 'antigravity',
            sessionId: res.convId,
            parentNativeId: res.parentNativeId,
            isBuiltinSub: res.isBuiltinSub,
            events: res.events,
            activeDays: res.activeDays,
            firstTsMs: res.firstTsMs,
            lastTsMs: res.lastTsMs,
          },
          tz,
        );
      }
      stmts.upsertSource.run(dbPath, 'antigravity', 'conv-db', combinedSize, combinedMtime, 0, res.maxStepIdx, res.convId, now);
    });
    updatedFiles++;
    changed = true;
  }

  // Antigravity built-in subagents via brain/<parent>/.system_generated/subagents/*.json
  const builtinAgyEdges: Array<{ parent: string; child: string }> = [];
  for (const root of agyRoots) {
    for (const conv of safeReaddir(root.brainDir)) {
      if (!conv.isDirectory()) continue;
      const subDir = path.join(root.brainDir, conv.name, '.system_generated', 'subagents');
      for (const f of safeReaddir(subDir)) {
        if (!f.isFile() || !f.name.endsWith('.json')) continue;
        const full = path.join(subDir, f.name);
        const st = safeStat(full);
        if (!st) continue;
        const prev = stmts.getSource.get(full) as SourceRow | undefined;
        if (prev && prev.size === st.size && prev.mtime_ms === st.mtimeMs) continue;
        const obj = readJsonObj(full);
        const childId = (typeof obj?.conversationId === 'string' && obj.conversationId.trim()) || f.name.slice(0, -5);
        if (childId && childId !== conv.name) builtinAgyEdges.push({ parent: conv.name, child: childId });
        stmts.upsertSource.run(full, 'antigravity', 'builtin-sub', st.size, st.mtimeMs, st.size, -1, childId, now);
        changed = true;
      }
    }
  }
  if (builtinAgyEdges.length) {
    runTx(db, () => {
      const upd = db.prepare(
        'UPDATE sessions SET parent_native_id = COALESCE(parent_native_id, ?), is_builtin_sub = 1 WHERE session_key = ?',
      );
      for (const e of builtinAgyEdges) {
        upd.run(e.parent, `antigravity:${e.child}`);
      }
    });
  }

  if (stop()) return { changed, scannedFiles, updatedFiles };

  // 5. Antigravity journals (<QED_HOME>/agy-main/journal/*.jsonl)
  const agyJournalDir = path.join(paths.qedHome, 'agy-main', 'journal');
  const agyJournals = safeReaddir(agyJournalDir).filter((e) => e.isFile() && e.name.endsWith('.jsonl'));
  for (let i = 0; i < agyJournals.length; i++) {
    if (stop()) return { changed, scannedFiles, updatedFiles };
    if (i > 0 && i % BATCH_YIELD_EVERY === 0) await yieldTick();
    const filePath = path.join(agyJournalDir, agyJournals[i].name);
    const qedId = agyJournals[i].name.slice(0, -6);
    const st = safeStat(filePath);
    if (!st) continue;
    scannedFiles++;
    const prev = stmts.getSource.get(filePath) as SourceRow | undefined;
    if (prev && prev.size === st.size && prev.mtime_ms === st.mtimeMs) continue;

    const reset = !prev || st.size < prev.byte_offset;
    let offset = reset ? 0 : prev.byte_offset;
    let jState: AgyJournalState = initialAgyJournalState();
    if (!reset && prev?.last_total_json) {
      try {
        jState = { ...jState, ...(JSON.parse(prev.last_total_json) as Partial<AgyJournalState>) };
      } catch {
        offset = 0;
      }
    }

    const allEvents: Array<[number, number]> = [];
    const allDays = new Set<string>();
    try {
      while (offset < st.size) {
        const len = Math.min(READ_CHUNK_BYTES, st.size - offset);
        const buf = readSlice(filePath, offset, len);
        if (!buf.length) break;
        const r = parseAgyJournalChunk(buf, offset, jState, tz);
        jState = r.state;
        for (const ev of r.events) allEvents.push(ev);
        for (const d of r.activeDays) allDays.add(d);
        if (r.nextOffset <= offset) {
          if (offset + len >= st.size) break;
          offset += len;
        } else {
          offset = r.nextOffset;
        }
      }

      runTx(db, () => {
        if (jState.convId) {
          stmts.upsertQedLink.run(qedId, null, 'antigravity', jState.convId, 0, now);
          const jTotal = jState.inUncached + jState.cacheRead + jState.cacheWrite + jState.outputTotal;
          const tsFirst = jState.firstTsMs ?? Math.round(st.mtimeMs);
          const tsLast = jState.lastTsMs ?? tsFirst;
          const dh = localDayHour(tsFirst, tz);
          const model = normalizeAgyModelName(
            jState.modelBase,
            jState.thoughtLevel ? `${jState.modelBase ?? ''} (${jState.thoughtLevel})` : null,
          );
          if (jTotal > 0 && !isExcludedModel(model)) {
            stmts.upsertAgyJournal.run(
              jState.convId,
              model,
              tsFirst,
              tsLast,
              dh.day,
              dh.hour,
              jState.inUncached,
              jState.cacheRead,
              jState.cacheWrite,
              jState.outputTotal,
              jState.reasoningThought,
            );
          }
          if (allEvents.length || allDays.size || jTotal > 0) {
            stmts.applySessionPatch(
              {
                harness: 'antigravity',
                sessionId: jState.convId,
                events: allEvents,
                activeDays: allDays,
                firstTsMs: jState.firstTsMs,
                lastTsMs: jState.lastTsMs,
              },
              tz,
            );
          }
        }
        stmts.upsertSource.run(filePath, 'antigravity', 'journal', st.size, st.mtimeMs, offset, -1, JSON.stringify(jState), now);
      });
      updatedFiles++;
      changed = true;
    } catch {
      /* transient error */
    }
  }

  // 6. QED cross-harness subagents & session links (<QED_HOME>/subagents/*.json + session files)
  if (indexQedSubagents(db, stmts, paths, now)) changed = true;

  // 7. Reconcile Antigravity journal fallbacks + rebuild materialized rollups if anything changed or rollups missing
  const hasRollups = Boolean(db.prepare('SELECT 1 FROM daily_rollups LIMIT 1').get());
  const prevTz = (db.prepare("SELECT value FROM meta WHERE key = 'time_zone'").get() as { value?: string } | undefined)?.value ?? '';
  const tzKey = tz ?? '';
  if (changed || !hasRollups || prevTz !== tzKey) {
    reconcileAgyJournalDeltas(db);
    rebuildRollups(db, tz);
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('updated_at', ?)").run(new Date().toISOString());
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('time_zone', ?)").run(tzKey);
    changed = true;
  }

  return { changed, scannedFiles, updatedFiles };
}

// ---------- QED cross-harness subagent graph ---------------------------------------------------

function indexQedSubagents(db: DatabaseSync, stmts: StatsStatements, paths: StatsPaths, now: number): boolean {
  let changed = false;
  const projectRoots = new Set<string>();
  projectRoots.add(path.join(paths.qedHome, 'chats'));

  // Collect known project roots from recent.json & projects.json
  const recent = readJsonArr(path.join(paths.qedHome, 'recent.json'));
  if (recent) {
    for (const item of recent) if (typeof item === 'string' && item.trim()) projectRoots.add(item.trim());
  }
  const projPrefs = readJsonObj(path.join(paths.qedHome, 'projects.json'));
  if (projPrefs) {
    if (Array.isArray(projPrefs.pinned)) {
      for (const item of projPrefs.pinned) if (typeof item === 'string' && item.trim()) projectRoots.add(item.trim());
    }
    if (projPrefs.names && typeof projPrefs.names === 'object') {
      for (const k of Object.keys(projPrefs.names as Record<string, unknown>)) if (k.trim()) projectRoots.add(k.trim());
    }
  }

  // Scan <QED_HOME>/subagents/*.json
  const subDir = path.join(paths.qedHome, 'subagents');
  for (const e of safeReaddir(subDir)) {
    if (!e.isFile() || !e.name.endsWith('.json')) continue;
    if (e.name === 'index.json' || e.name.startsWith('mailbox-')) continue;
    const full = path.join(subDir, e.name);
    const st = safeStat(full);
    if (!st) continue;
    const prev = stmts.getSource.get(full) as SourceRow | undefined;
    if (prev && prev.size === st.size && prev.mtime_ms === st.mtimeMs) continue;

    const data = readJsonObj(full);
    if (!data || !Array.isArray(data.children)) continue;
    const parentQedId = typeof data.parent === 'string' && data.parent.trim() ? data.parent.trim() : e.name.slice(0, -5);

    runTx(db, () => {
      for (const rawChild of data.children as unknown[]) {
        if (!rawChild || typeof rawChild !== 'object') continue;
        const c = rawChild as Record<string, unknown>;
        const agentObj = c.agent && typeof c.agent === 'object' ? (c.agent as Record<string, unknown>) : null;
        const childQedId = typeof agentObj?.id === 'string' ? agentObj.id.trim() : '';
        if (!childQedId) continue;

        if (typeof c.root === 'string' && c.root.trim()) projectRoots.add(c.root.trim());
        const prog = typeof agentObj?.program === 'string' ? agentObj.program : '';
        const codexThread = typeof c.codex_thread === 'string' && c.codex_thread.trim() ? c.codex_thread.trim().toLowerCase() : '';
        const agySession = typeof c.agy_session === 'string' && c.agy_session.trim() ? c.agy_session.trim() : '';
        const transcript = typeof c.transcript === 'string' && c.transcript.trim() ? c.transcript.trim() : '';

        let harness: 'claude' | 'codex' | 'antigravity' = 'claude';
        let nativeId = childQedId;
        if (prog === 'codex' || codexThread) {
          harness = 'codex';
          nativeId = codexThread || (typeof agentObj?.session_id === 'string' ? agentObj.session_id.toLowerCase() : childQedId);
        } else if (prog === 'antigravity' || agySession) {
          harness = 'antigravity';
          nativeId = agySession || (typeof agentObj?.session_id === 'string' ? agentObj.session_id : childQedId);
        } else if (transcript) {
          nativeId = path.basename(transcript, path.extname(transcript));
        }

        stmts.upsertQedLink.run(childQedId, parentQedId, harness, nativeId, 1, now);
      }
      stmts.upsertSource.run(full, 'claude', 'qed-subagents', st.size, st.mtimeMs, st.size, -1, null, now);
    });
    changed = true;
  }

  // Scan <root>/.qed/sessions/*.json to resolve parent QED session_id -> native (codex_thread / agy_session / claude)
  for (const root of projectRoots) {
    const sessDir = path.join(root, '.qed', 'sessions');
    const entries = safeReaddir(sessDir);
    if (!entries.length) continue;
    const batch: Array<{ file: string; st: fs.Stats; qedId: string; parent: string | null; harness: string; nativeId: string; isSub: number }> = [];
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.json')) continue;
      const full = path.join(sessDir, e.name);
      const st = safeStat(full);
      if (!st) continue;
      const prev = stmts.getSource.get(full) as SourceRow | undefined;
      if (prev && prev.size === st.size && prev.mtime_ms === st.mtimeMs) continue;
      const obj = readJsonObj(full);
      if (!obj || typeof obj.session_id !== 'string') continue;
      const qedId = obj.session_id.trim();
      const agent = obj.agent;
      const codexThread = typeof obj.codex_thread === 'string' && obj.codex_thread.trim() ? obj.codex_thread.trim().toLowerCase() : '';
      const agySession = typeof obj.agy_session === 'string' && obj.agy_session.trim() ? obj.agy_session.trim() : '';
      const parent = typeof obj.parent_session === 'string' && obj.parent_session.trim() ? obj.parent_session.trim() : null;
      let harness = 'claude';
      let nativeId = qedId;
      if (agent === 'codex' || codexThread) {
        harness = 'codex';
        nativeId = codexThread || qedId.toLowerCase();
      } else if (agent === 'antigravity' || agySession) {
        harness = 'antigravity';
        nativeId = agySession || qedId;
      }
      batch.push({ file: full, st, qedId, parent, harness, nativeId, isSub: parent ? 1 : 0 });
    }
    if (batch.length) {
      runTx(db, () => {
        for (const b of batch) {
          stmts.upsertQedLink.run(b.qedId, b.parent, b.harness, b.nativeId, b.isSub, now);
          stmts.upsertSource.run(b.file, b.harness, 'qed-session', b.st.size, b.st.mtimeMs, b.st.size, -1, null, now);
        }
      });
      changed = true;
    }
  }

  return changed;
}

// ---------- Reconcile Antigravity journal fallback deltas --------------------------------------

function reconcileAgyJournalDeltas(db: DatabaseSync): void {
  const jRows = db.prepare('SELECT * FROM agy_journal_totals').all() as Array<{
    conv_id: string;
    model: string;
    first_ts_ms: number;
    last_ts_ms: number;
    local_day: string;
    local_hour: number;
    in_uncached: number;
    cache_read: number;
    cache_write: number;
    output_total: number;
    reasoning_thought: number;
  }>;
  if (!jRows.length) return;

  const dbSumsStmt = db.prepare(`
    SELECT
      COALESCE(SUM(in_uncached), 0) AS in_u,
      COALESCE(SUM(cache_read), 0) AS cr,
      COALESCE(SUM(cache_write), 0) AS cw,
      COALESCE(SUM(output_total), 0) AS out_t,
      COALESCE(SUM(COALESCE(reasoning_thought, 0)), 0) AS th
    FROM llm_calls
    WHERE harness = 'antigravity' AND session_id = ? AND dedup_key NOT LIKE 'agy:journal-delta:%'
  `);
  const upsertDelta = db.prepare(`
    INSERT INTO llm_calls (
      dedup_key, harness, session_id, own_id, is_subagent, model,
      ts_ms, local_day, local_hour,
      in_uncached, cache_read, cache_write, output_total, reasoning_thought
    ) VALUES (?, 'antigravity', ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(dedup_key) DO UPDATE SET
      in_uncached = MAX(llm_calls.in_uncached, excluded.in_uncached),
      cache_read = MAX(llm_calls.cache_read, excluded.cache_read),
      cache_write = MAX(llm_calls.cache_write, excluded.cache_write),
      output_total = MAX(llm_calls.output_total, excluded.output_total),
      reasoning_thought = MAX(COALESCE(llm_calls.reasoning_thought, 0), COALESCE(excluded.reasoning_thought, 0))
  `);
  const delDelta = db.prepare('DELETE FROM llm_calls WHERE dedup_key = ?');

  runTx(db, () => {
    for (const j of jRows) {
      const dbSum = dbSumsStmt.get(j.conv_id) as { in_u: number; cr: number; cw: number; out_t: number; th: number };
      const jTotal = j.in_uncached + j.cache_read + j.cache_write + j.output_total;
      const dbTotal = dbSum.in_u + dbSum.cr + dbSum.cw + dbSum.out_t;
      const key = `agy:journal-delta:${j.conv_id}`;
      if (jTotal > dbTotal) {
        const dIn = Math.max(0, j.in_uncached - dbSum.in_u);
        const dCr = Math.max(0, j.cache_read - dbSum.cr);
        const dCw = Math.max(0, j.cache_write - dbSum.cw);
        const dOut = Math.max(0, j.output_total - dbSum.out_t);
        const dTh = Math.min(dOut, Math.max(0, j.reasoning_thought - dbSum.th));
        if (dIn + dCr + dCw + dOut > 0) {
          upsertDelta.run(key, j.conv_id, j.conv_id, j.model, j.first_ts_ms, j.local_day, j.local_hour, dIn, dCr, dCw, dOut, dTh);
        }
      } else {
        delDelta.run(key);
      }
    }
  });
}

// ---------- Materialized rollup rebuild --------------------------------------------------------

/**
 * Rebuilds session own-token pre-aggregates, QED parent links, and materialized daily/model/hour rollups
 * inside a single atomic transaction so `GET /api/stats` and `GET /api/stats/summary` execute in < 5 ms.
 */
export function rebuildRollups(db: DatabaseSync, timeZone?: string): void {
  runTx(db, () => {
    // 1. Update sessions.tokens_own_* & first/last timestamps from deduplicated llm_calls
    db.exec(`
      UPDATE sessions
      SET tokens_own_total = 0, tokens_own_in = 0, tokens_own_cr = 0,
          tokens_own_cw = 0, tokens_own_out = 0, tokens_own_thought = 0
    `);
    const callAgg = db.prepare(`
      SELECT
        harness,
        session_id,
        MIN(ts_ms) AS min_ts,
        MAX(ts_ms) AS max_ts,
        SUM(in_uncached) AS in_u,
        SUM(cache_read) AS cr,
        SUM(cache_write) AS cw,
        SUM(output_total) AS out_t,
        SUM(COALESCE(reasoning_thought, 0)) AS th,
        MIN(is_subagent) AS min_sub
      FROM llm_calls
      GROUP BY harness, session_id
    `).all() as Array<{
      harness: string;
      session_id: string;
      min_ts: number;
      max_ts: number;
      in_u: number;
      cr: number;
      cw: number;
      out_t: number;
      th: number;
      min_sub: number;
    }>;

    const upsertSessTok = db.prepare(`
      INSERT INTO sessions (
        session_key, harness, session_id, is_builtin_sub, is_qed_sub,
        first_ts_ms, last_ts_ms, first_day, first_hour, active_15m_ms,
        tokens_own_total, tokens_own_in, tokens_own_cr, tokens_own_cw, tokens_own_out, tokens_own_thought
      ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_key) DO UPDATE SET
        first_ts_ms = CASE
          WHEN sessions.first_ts_ms IS NULL OR excluded.first_ts_ms < sessions.first_ts_ms THEN excluded.first_ts_ms
          ELSE sessions.first_ts_ms END,
        last_ts_ms = CASE
          WHEN sessions.last_ts_ms IS NULL OR excluded.last_ts_ms > sessions.last_ts_ms THEN excluded.last_ts_ms
          ELSE sessions.last_ts_ms END,
        first_day = CASE
          WHEN sessions.first_ts_ms IS NULL OR excluded.first_ts_ms < sessions.first_ts_ms THEN excluded.first_day
          ELSE sessions.first_day END,
        first_hour = CASE
          WHEN sessions.first_ts_ms IS NULL OR excluded.first_ts_ms < sessions.first_ts_ms THEN excluded.first_hour
          ELSE sessions.first_hour END,
        tokens_own_total = excluded.tokens_own_total,
        tokens_own_in = excluded.tokens_own_in,
        tokens_own_cr = excluded.tokens_own_cr,
        tokens_own_cw = excluded.tokens_own_cw,
        tokens_own_out = excluded.tokens_own_out,
        tokens_own_thought = excluded.tokens_own_thought
    `);

    for (const r of callAgg) {
      const dh = localDayHour(r.min_ts, timeZone);
      const total = r.in_u + r.cr + r.cw + r.out_t;
      upsertSessTok.run(
        `${r.harness}:${r.session_id}`,
        r.harness,
        r.session_id,
        r.min_sub ? 1 : 0,
        r.min_ts,
        r.max_ts,
        dh.day,
        dh.hour,
        total,
        r.in_u,
        r.cr,
        r.cw,
        r.out_t,
        r.th,
      );
    }

    // 2. Resolve QED subagent parent links into sessions.parent_qed_id (stored as parent's session_key)
    const links = db.prepare('SELECT qed_id, parent_qed_id, harness, native_id, is_qed_sub FROM qed_session_links').all() as Array<{
      qed_id: string;
      parent_qed_id: string | null;
      harness: string | null;
      native_id: string | null;
      is_qed_sub: number;
    }>;
    const qedToSessionKey = new Map<string, string>();
    for (const l of links) {
      if (l.harness && l.native_id) qedToSessionKey.set(l.qed_id, `${l.harness}:${l.native_id}`);
    }
    // Also map session_id -> session_key directly (handles Claude parents whose qed_id === session_id)
    const existingKeys = new Map<string, string>();
    for (const s of db.prepare('SELECT session_key, session_id FROM sessions').all() as Array<{ session_key: string; session_id: string }>) {
      existingKeys.set(s.session_id, s.session_key);
      existingKeys.set(s.session_id.toLowerCase(), s.session_key);
    }
    const updQedChild = db.prepare('UPDATE sessions SET parent_qed_id = ?, is_qed_sub = 1 WHERE session_key = ?');
    for (const l of links) {
      if (!l.is_qed_sub || !l.harness || !l.native_id) continue;
      const childKey = `${l.harness}:${l.native_id}`;
      let parentKey: string | null = null;
      if (l.parent_qed_id) {
        parentKey =
          qedToSessionKey.get(l.parent_qed_id) ??
          existingKeys.get(l.parent_qed_id) ??
          existingKeys.get(l.parent_qed_id.toLowerCase()) ??
          `qed:${l.parent_qed_id}`;
      }
      if (parentKey && parentKey !== childKey) {
        updQedChild.run(parentKey, childKey);
      }
    }

    // 3. Rebuild daily_rollups, daily_model_rollups, daily_hour_rollups
    db.exec('DELETE FROM daily_rollups; DELETE FROM daily_model_rollups; DELETE FROM daily_hour_rollups;');

    // Load historical Claude baseline if present
    const blRow = db.prepare('SELECT * FROM historical_baseline WHERE harness = \'claude\'').get() as
      | {
          counted_before_ms: number;
          last_computed_date: string;
          daily_activity_json: string;
          daily_model_tokens_json: string;
        }
      | undefined;
    const baseline = blRow
      ? {
          countedBeforeMs: blRow.counted_before_ms,
          lastComputedDate: blRow.last_computed_date,
          dailyActivity: JSON.parse(blRow.daily_activity_json) as ClaudeBaseline['dailyActivity'],
          dailyModelTokens: JSON.parse(blRow.daily_model_tokens_json) as ClaudeBaseline['dailyModelTokens'],
        }
      : null;

    // Collect raw llm_calls grouped by (harness, local_day) and (harness, local_day, model)
    interface RawDay {
      inU: number;
      cr: number;
      cw: number;
      outT: number;
      th: number;
      models: Map<string, { inU: number; cr: number; cw: number; outT: number; th: number }>;
    }
    const rawByHarnessDay = new Map<string, Map<string, RawDay>>();
    const getRawDay = (harness: string, day: string): RawDay => {
      let hm = rawByHarnessDay.get(harness);
      if (!hm) {
        hm = new Map();
        rawByHarnessDay.set(harness, hm);
      }
      let d = hm.get(day);
      if (!d) {
        d = { inU: 0, cr: 0, cw: 0, outT: 0, th: 0, models: new Map() };
        hm.set(day, d);
      }
      return d;
    };

    const callModelRows = db.prepare(`
      SELECT harness, local_day, model,
             SUM(in_uncached) AS in_u, SUM(cache_read) AS cr, SUM(cache_write) AS cw,
             SUM(output_total) AS out_t, SUM(COALESCE(reasoning_thought, 0)) AS th
      FROM llm_calls
      GROUP BY harness, local_day, model
    `).all() as Array<{
      harness: string;
      local_day: string;
      model: string;
      in_u: number;
      cr: number;
      cw: number;
      out_t: number;
      th: number;
    }>;

    for (const r of callModelRows) {
      const d = getRawDay(r.harness, r.local_day);
      d.inU += r.in_u;
      d.cr += r.cr;
      d.cw += r.cw;
      d.outT += r.out_t;
      d.th += r.th;
      d.models.set(r.model, { inU: r.in_u, cr: r.cr, cw: r.cw, outT: r.out_t, th: r.th });
    }

    // Collect user sessions (excluding builtin & QED subagents) for daily session counts, hourly starts, and activity days
    const userSessByDay = new Map<string, Map<string, number>>();
    const activeEventDays = new Map<string, Set<string>>();
    const hourStarts = new Map<string, number>();

    const allSessions = db.prepare(`
      SELECT harness, is_builtin_sub, is_qed_sub, first_day, first_hour, user_event_days_json, tokens_own_total
      FROM sessions
    `).all() as Array<{
      harness: string;
      is_builtin_sub: number;
      is_qed_sub: number;
      first_day: string | null;
      first_hour: number | null;
      user_event_days_json: string | null;
      tokens_own_total: number;
    }>;

    for (const s of allSessions) {
      const isUser = s.is_builtin_sub === 0 && s.is_qed_sub === 0;
      if (isUser && s.first_day) {
        let hm = userSessByDay.get(s.harness);
        if (!hm) {
          hm = new Map();
          userSessByDay.set(s.harness, hm);
        }
        hm.set(s.first_day, (hm.get(s.first_day) ?? 0) + 1);

        if (s.first_hour !== null && s.first_hour >= 0 && s.first_hour < 24) {
          const hk = `${s.harness}\0${s.first_day}\0${s.first_hour}`;
          hourStarts.set(hk, (hourStarts.get(hk) ?? 0) + 1);
        }
      }
      if (s.user_event_days_json) {
        let ds = activeEventDays.get(s.harness);
        if (!ds) {
          ds = new Set();
          activeEventDays.set(s.harness, ds);
        }
        try {
          const arr = JSON.parse(s.user_event_days_json) as unknown;
          if (Array.isArray(arr)) {
            for (const d of arr) if (typeof d === 'string') ds.add(d);
          }
        } catch {
          /* ignore */
        }
      }
    }

    const insDaily = db.prepare(`
      INSERT INTO daily_rollups (harness, day, total, in_uncached, cache_read, cache_write, output_total, reasoning_thought, sessions, active, quality)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insModel = db.prepare(`
      INSERT INTO daily_model_rollups (harness, day, model, total, in_uncached, cache_read, cache_write, output_total, reasoning_thought, quality)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insHour = db.prepare('INSERT INTO daily_hour_rollups (harness, day, hour, starts) VALUES (?, ?, ?, ?)');

    // Write daily_hour_rollups
    for (const [key, cnt] of hourStarts) {
      const [h, d, hr] = key.split('\0');
      insHour.run(h, d, Number(hr), cnt);
    }

    // Write Codex & Antigravity daily_rollups + daily_model_rollups
    for (const harness of ['codex', 'antigravity'] as const) {
      const days = new Set<string>();
      for (const d of rawByHarnessDay.get(harness)?.keys() ?? []) days.add(d);
      for (const d of userSessByDay.get(harness)?.keys() ?? []) days.add(d);
      for (const d of activeEventDays.get(harness) ?? []) days.add(d);

      for (const day of days) {
        const raw = rawByHarnessDay.get(harness)?.get(day);
        const sess = userSessByDay.get(harness)?.get(day) ?? 0;
        const total = raw ? raw.inU + raw.cr + raw.cw + raw.outT : 0;
        const active = total > 0 || sess > 0 || (activeEventDays.get(harness)?.has(day) ?? false) ? 1 : 0;
        const quality = total > 0 ? 2 : 0;
        insDaily.run(
          harness,
          day,
          total,
          raw?.inU ?? 0,
          raw?.cr ?? 0,
          raw?.cw ?? 0,
          raw?.outT ?? 0,
          raw?.th ?? 0,
          sess,
          active,
          quality,
        );
        if (raw) {
          for (const [model, mv] of raw.models) {
            const mt = mv.inU + mv.cr + mv.cw + mv.outT;
            if (mt > 0) insModel.run(harness, day, model, mt, mv.inU, mv.cr, mv.cw, mv.outT, mv.th, 2);
          }
        }
      }
    }

    // Write Claude Code daily_rollups + daily_model_rollups (seamless join with stats-cache.json baseline)
    const claudeDays = new Set<string>();
    for (const d of rawByHarnessDay.get('claude')?.keys() ?? []) claudeDays.add(d);
    for (const d of userSessByDay.get('claude')?.keys() ?? []) claudeDays.add(d);
    for (const d of activeEventDays.get('claude') ?? []) claudeDays.add(d);
    if (baseline) {
      for (const d of Object.keys(baseline.dailyActivity)) claudeDays.add(d);
      for (const d of Object.keys(baseline.dailyModelTokens)) claudeDays.add(d);
    }

    for (const day of claudeDays) {
      const raw = rawByHarnessDay.get('claude')?.get(day);
      const rawTotal = raw ? raw.inU + raw.cr + raw.cw + raw.outT : 0;
      const rawSess = userSessByDay.get('claude')?.get(day) ?? 0;
      const isBaselineDay = baseline !== null && day <= baseline.lastComputedDate;

      if (!isBaselineDay) {
        const active = rawTotal > 0 || rawSess > 0 || (activeEventDays.get('claude')?.has(day) ?? false) ? 1 : 0;
        const quality = rawTotal > 0 ? 2 : 0;
        insDaily.run(
          'claude',
          day,
          rawTotal,
          raw?.inU ?? 0,
          raw?.cr ?? 0,
          raw?.cw ?? 0,
          raw?.outT ?? 0,
          0,
          rawSess,
          active,
          quality,
        );
        if (raw) {
          for (const [model, mv] of raw.models) {
            const mt = mv.inU + mv.cr + mv.cw + mv.outT;
            if (mt > 0) insModel.run('claude', day, model, mt, mv.inU, mv.cr, mv.cw, mv.outT, 0, 2);
          }
        }
        continue;
      }

      const act = baseline.dailyActivity[day];
      const dmt = baseline.dailyModelTokens[day];
      const cacheDayTotal = dmt ? Object.values(dmt).reduce((a, b) => a + b, 0) : 0;
      const sess = Math.max(act?.sessions ?? 0, rawSess);

      if (raw && rawTotal > 0 && (cacheDayTotal === 0 || rawTotal >= cacheDayTotal * 0.9)) {
        // Full raw JSONL coverage for this day — keep exact 4-bucket breakdown!
        insDaily.run('claude', day, rawTotal, raw.inU, raw.cr, raw.cw, raw.outT, 0, sess, 1, 2);
        for (const [model, mv] of raw.models) {
          const mt = mv.inU + mv.cr + mv.cw + mv.outT;
          if (mt > 0) insModel.run('claude', day, model, mt, mv.inU, mv.cr, mv.cw, mv.outT, 0, 2);
        }
      } else if (cacheDayTotal > 0 || rawTotal > 0) {
        // Historical day from stats-cache dailyModelTokens (total known, breakdown partial/unavailable).
        const total = Math.max(cacheDayTotal, rawTotal);
        insDaily.run('claude', day, total, raw?.inU ?? 0, raw?.cr ?? 0, raw?.cw ?? 0, raw?.outT ?? 0, 0, sess, 1, 1);
        const models = new Set<string>([...Object.keys(dmt ?? {}), ...(raw ? raw.models.keys() : [])]);
        for (const model of models) {
          const ct = dmt?.[model] ?? 0;
          const rv = raw?.models.get(model);
          const rt = rv ? rv.inU + rv.cr + rv.cw + rv.outT : 0;
          const mt = Math.max(ct, rt);
          if (mt <= 0) continue;
          const q = rv && rt >= ct * 0.9 ? 2 : 1;
          insModel.run('claude', day, model, mt, rv?.inU ?? 0, rv?.cr ?? 0, rv?.cw ?? 0, rv?.outT ?? 0, 0, q);
        }
      } else if (act || rawSess > 0 || activeEventDays.get('claude')?.has(day)) {
        // Early dailyActivity day before dailyModelTokens existed (quality = 0).
        insDaily.run('claude', day, 0, 0, 0, 0, 0, 0, sess, 1, 0);
      }
    }
  });
}
