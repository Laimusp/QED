/**
 * Eternal incremental SQLite store (`<QED_HOME>/stats.sqlite`, WAL mode) using Node's built-in `node:sqlite` (T-401).
 * Never runs on the main HTTP server thread — opened only inside the dedicated background worker process.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const STATS_SCHEMA_VERSION = 1;

const DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
  path TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  kind TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms REAL NOT NULL,
  byte_offset INTEGER NOT NULL DEFAULT 0,
  last_step_idx INTEGER NOT NULL DEFAULT -1,
  last_total_json TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS llm_calls (
  dedup_key TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  session_id TEXT NOT NULL,
  own_id TEXT NOT NULL,
  is_subagent INTEGER NOT NULL DEFAULT 0,
  model TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  local_day TEXT NOT NULL,
  local_hour INTEGER NOT NULL,
  in_uncached INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  output_total INTEGER NOT NULL,
  reasoning_thought INTEGER
);

CREATE INDEX IF NOT EXISTS idx_llm_calls_harness_day ON llm_calls (harness, local_day);
CREATE INDEX IF NOT EXISTS idx_llm_calls_harness_sess ON llm_calls (harness, session_id);
CREATE INDEX IF NOT EXISTS idx_llm_calls_harness_ts ON llm_calls (harness, ts_ms);

CREATE TABLE IF NOT EXISTS historical_baseline (
  harness TEXT PRIMARY KEY,
  counted_before_ms INTEGER NOT NULL,
  last_computed_date TEXT NOT NULL,
  first_session_date TEXT,
  total_sessions INTEGER NOT NULL,
  model_usage_json TEXT NOT NULL,
  daily_activity_json TEXT NOT NULL,
  daily_model_tokens_json TEXT NOT NULL,
  hour_counts_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agy_model_enums (
  enum_id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL,
  display_name TEXT
);

CREATE TABLE IF NOT EXISTS agy_journal_totals (
  conv_id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  first_ts_ms INTEGER NOT NULL,
  last_ts_ms INTEGER NOT NULL,
  local_day TEXT NOT NULL,
  local_hour INTEGER NOT NULL,
  in_uncached INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  output_total INTEGER NOT NULL,
  reasoning_thought INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_key TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  session_id TEXT NOT NULL,
  parent_native_id TEXT,
  parent_qed_id TEXT,
  is_builtin_sub INTEGER NOT NULL DEFAULT 0,
  is_qed_sub INTEGER NOT NULL DEFAULT 0,
  first_ts_ms INTEGER,
  last_ts_ms INTEGER,
  first_day TEXT,
  first_hour INTEGER,
  active_15m_ms INTEGER NOT NULL DEFAULT 0,
  last_event_ts_ms INTEGER,
  user_event_days_json TEXT,
  tokens_own_total INTEGER NOT NULL DEFAULT 0,
  tokens_own_in INTEGER NOT NULL DEFAULT 0,
  tokens_own_cr INTEGER NOT NULL DEFAULT 0,
  tokens_own_cw INTEGER NOT NULL DEFAULT 0,
  tokens_own_out INTEGER NOT NULL DEFAULT 0,
  tokens_own_thought INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_sessions_harness_day ON sessions (harness, first_day);
CREATE INDEX IF NOT EXISTS idx_sessions_parent_native ON sessions (harness, parent_native_id);
CREATE INDEX IF NOT EXISTS idx_sessions_parent_qed ON sessions (parent_qed_id);

CREATE TABLE IF NOT EXISTS qed_session_links (
  qed_id TEXT PRIMARY KEY,
  parent_qed_id TEXT,
  harness TEXT,
  native_id TEXT,
  is_qed_sub INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_qed_links_native ON qed_session_links (harness, native_id);
CREATE INDEX IF NOT EXISTS idx_qed_links_parent ON qed_session_links (parent_qed_id);

CREATE TABLE IF NOT EXISTS daily_rollups (
  harness TEXT NOT NULL,
  day TEXT NOT NULL,
  total INTEGER NOT NULL,
  in_uncached INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  output_total INTEGER NOT NULL,
  reasoning_thought INTEGER NOT NULL,
  sessions INTEGER NOT NULL,
  active INTEGER NOT NULL,
  quality INTEGER NOT NULL,
  PRIMARY KEY (harness, day)
);

CREATE TABLE IF NOT EXISTS daily_model_rollups (
  harness TEXT NOT NULL,
  day TEXT NOT NULL,
  model TEXT NOT NULL,
  total INTEGER NOT NULL,
  in_uncached INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  output_total INTEGER NOT NULL,
  reasoning_thought INTEGER NOT NULL,
  quality INTEGER NOT NULL,
  PRIMARY KEY (harness, day, model)
);

CREATE TABLE IF NOT EXISTS daily_hour_rollups (
  harness TEXT NOT NULL,
  day TEXT NOT NULL,
  hour INTEGER NOT NULL,
  starts INTEGER NOT NULL,
  PRIMARY KEY (harness, day, hour)
);
`;

export function openStatsDb(dbPath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA temp_store = MEMORY;');
  db.exec(DDL);
  const cur = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value?: string } | undefined;
  if (!cur) {
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(STATS_SCHEMA_VERSION));
  }
  return db;
}

export function statsDbPath(qedHomeDir: string): string {
  return path.join(qedHomeDir, 'stats.sqlite');
}
