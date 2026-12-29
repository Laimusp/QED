/**
 * Dedicated background Node process for `<QED_HOME>/stats.sqlite` indexing and fast queries (T-401).
 * Keeps all synchronous `node:sqlite` I/O off the main QED server event loop (per D-2026-12-09-T309).
 * Protocol: newline-delimited JSON on stdin/stdout; exits cleanly on `close` or stdin EOF.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { StatsHarnessFilter, StatsPeriod, StatsResponse, StatsSummaryResponse } from '../../shared/api.js';
import { runIndexPass, type IndexResult, type StatsPaths } from './indexer.js';
import { queryStats, queryStatsSummary } from './query.js';
import { openStatsDb } from './schema.js';

export type WorkerRequest =
  | { id: number; op: 'init'; dbPath: string; paths: StatsPaths }
  | { id: number; op: 'updatePaths'; paths: StatsPaths }
  | { id: number; op: 'index'; timeZone?: string }
  | { id: number; op: 'summary'; timeZone?: string }
  | { id: number; op: 'stats'; period: StatsPeriod; harness: StatsHarnessFilter; timeZone?: string }
  | { id: number; op: 'close' };

export type WorkerMessage =
  | { id: number; ok: true; summary?: StatsSummaryResponse; stats?: StatsResponse; result?: IndexResult }
  | { id: number; ok: false; error: string }
  | { event: 'summary'; summary: StatsSummaryResponse };

let db: DatabaseSync | null = null;
let paths: StatsPaths | null = null;
let indexing = false;
let indexPromise: Promise<{ result: IndexResult; summary: StatsSummaryResponse }> | null = null;
let stopping = false;

function writeMsg(msg: WorkerMessage): void {
  try {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  } catch {
    /* parent closed stdout */
  }
}

function effectiveTz(reqTz?: string): string | undefined {
  return reqTz || paths?.timeZone || undefined;
}

function triggerIndex(reqTz?: string): Promise<{ result: IndexResult; summary: StatsSummaryResponse }> {
  if (indexPromise) return indexPromise;
  if (!db || !paths) {
    return Promise.reject(new Error('база статистики не инициализирована'));
  }
  const activeDb = db;
  const activePaths: StatsPaths = { ...paths, timeZone: effectiveTz(reqTz) };
  indexing = true;
  writeMsg({ event: 'summary', summary: queryStatsSummary(activeDb, { indexing: true, timeZone: activePaths.timeZone }) });

  const p = runIndexPass(activeDb, activePaths, () => stopping)
    .then((result) => {
      indexing = false;
      const summary = queryStatsSummary(activeDb, { indexing: false, timeZone: activePaths.timeZone });
      writeMsg({ event: 'summary', summary });
      return { result, summary };
    })
    .catch((e) => {
      indexing = false;
      throw e;
    })
    .finally(() => {
      if (indexPromise === p) indexPromise = null;
    });
  indexPromise = p;
  return p;
}

function handleMessage(req: WorkerRequest): void {
  if (req.op === 'close') {
    stopping = true;
    try {
      db?.close();
    } catch {
      /* ignore */
    }
    db = null;
    writeMsg({ id: req.id, ok: true });
    process.exit(0);
  }

  if (req.op === 'init') {
    try {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
      paths = req.paths;
      db = openStatsDb(req.dbPath);
      const summary = queryStatsSummary(db, { indexing, timeZone: paths.timeZone });
      writeMsg({ id: req.id, ok: true, summary });
    } catch (e) {
      writeMsg({ id: req.id, ok: false, error: (e as Error).message });
    }
    return;
  }

  if (req.op === 'updatePaths') {
    paths = req.paths;
    writeMsg({ id: req.id, ok: true });
    return;
  }

  if (!db || !paths) {
    writeMsg({ id: req.id, ok: false, error: 'база статистики не открыта' });
    return;
  }

  if (req.op === 'summary') {
    try {
      const summary = queryStatsSummary(db, { indexing, timeZone: effectiveTz(req.timeZone) });
      writeMsg({ id: req.id, ok: true, summary });
    } catch (e) {
      writeMsg({ id: req.id, ok: false, error: (e as Error).message });
    }
    return;
  }

  if (req.op === 'stats') {
    try {
      const stats = queryStats(db, {
        period: req.period,
        harness: req.harness,
        indexing,
        timeZone: effectiveTz(req.timeZone),
      });
      writeMsg({ id: req.id, ok: true, stats });
    } catch (e) {
      writeMsg({ id: req.id, ok: false, error: (e as Error).message });
    }
    return;
  }

  if (req.op === 'index') {
    triggerIndex(req.timeZone)
      .then(({ result, summary }) => writeMsg({ id: req.id, ok: true, result, summary }))
      .catch((e) => writeMsg({ id: req.id, ok: false, error: (e as Error).message }));
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf('\n');
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try {
      handleMessage(JSON.parse(line) as WorkerRequest);
    } catch {
      /* ignore malformed line */
    }
  }
});

process.stdin.on('end', () => {
  stopping = true;
  try {
    db?.close();
  } catch {
    /* ignore */
  }
  process.exit(0);
});
