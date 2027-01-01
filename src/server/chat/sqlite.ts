/**
 * A SQLite base Claude sent to the chat, read on the PC (T-309, `GET|POST /api/sessions/:id/file/db`): its tables and
 * views, a page of rows of one, or the rows of the person's query. The base is opened for reading only (a change is
 * refused by SQLite itself), `ATTACH` is refused (no other file of the disk through a query).
 *
 * `node:sqlite` is synchronous: a count of a table of millions of rows or a query with a sort over all of them would
 * hold the server's one thread and the whole board with it. So each read runs in a Node process of its own, killed
 * after DB_TIME_MS — the board answers meanwhile; a stopped read answers why. Not a worker thread: SQLite inside one call
 * (a count, a recursive query without end) never comes back to JS, and a thread is stopped only between JS steps — it
 * would spin on after the answer; a process dies at once.
 */
import { spawn } from 'node:child_process';
import { CHAT_DB_QUERY_ROWS_MAX, CHAT_DB_ROWS_MAX, type ChatDbOptions, type ChatFileDbResponse } from '../../shared/api.js';

/** The longest read of a base: past it the worker is stopped and the person told why. */
export const DB_TIME_MS = 10_000;
/** A text cell longer than this is cut (a page of 500 rows of a column of documents would be megabytes). */
export const DB_TEXT_MAX = 2000;

export type DbJob = ChatDbOptions & { mode: 'table' | 'query' | 'cell'; file: string };

export type DbResult = { ok: true; data: ChatFileDbResponse } | { ok: false; error: string };

/**
 * Bytes of the rows of an answer at most: the reader stops collecting past it (a page of 500 rows of hundreds of columns of
 * long texts would be gigabytes), and the server never parses more than OUT_MAX — a parse of the answer holds its thread.
 */
const ROWS_BYTES_MAX = 12 * 1024 * 1024;
const OUT_MAX = 16 * 1024 * 1024;
/** Reads of bases at once: a process each; the next ones wait their turn, past DB_QUEUE_MAX waiting — refused. */
const DB_RUNNING_MAX = 2;
const DB_QUEUE_MAX = 8;
const TOO_BIG = 'ответ базы слишком большой — сузь запрос (меньше столбцов, LIMIT)';

/**
 * The code of the reading process: plain CommonJS of Node itself (`node -e` — no file to find in dist, under tsx or
 * vitest alike); the job comes on stdin, the answer goes to stdout as JSON. Its words are the person's: they come back
 * as the error of the answer.
 */
const READER = String.raw`
let sqlite;
try {
  sqlite = require('node:sqlite');
} catch {}
const TEXT_MAX = ${DB_TEXT_MAX};
const ROWS_BYTES_MAX = ${ROWS_BYTES_MAX};
const TOO_BIG = ${JSON.stringify(TOO_BIG)};
const COUNT_MS = 1500;
const q = (name) => '"' + String(name).replace(/"/g, '""') + '"';
const cell = (v) => {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : String(v);
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (v instanceof Uint8Array) return '[двоичные данные, ' + v.length + ' Б]';
  const s = String(v);
  return !job.full && job.mode !== 'cell' && s.length > TEXT_MAX ? s.slice(0, TEXT_MAX) + '…' : s;
};
// rows of an answer, their bytes counted as they come: past ROWS_BYTES_MAX — stopped
const collect = (iter, max) => {
  const clipped = [];
  const rows = [];
  let n = 0;
  let bytes = 0;
  for (const r of iter) {
    if (n < max) {
      if (job.mode === 'cell' && job.sql !== undefined && n !== job.row) { n++; continue; }
      const row = (job.mode === 'cell' && job.column !== undefined ? [r[job.column]] : r).map(cell);
      if (!job.full && job.mode !== 'cell') r.forEach((v, col) => {
        if (typeof v === 'string' && v.length > TEXT_MAX) clipped.push([n, col]);
      });
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (bytes > ROWS_BYTES_MAX) return null;
      rows.push(row);
      if (job.mode === 'cell') break;
    }
    n++;
    if (n > max) break;
  }
  return { rows, n, ...(clipped.length ? { clipped } : {}) };
};
const run = () => {
  // StatementSync.columns() and rows as arrays came in Node 22.16 / 24: an older Node reads no base here
  if (!sqlite || typeof sqlite.StatementSync?.prototype.columns !== 'function') return { ok: false, error: 'на этой версии Node (' + process.version + ') базы SQLite не читаются — обнови Node до 24' };
  let db;
  try {
    db = new sqlite.DatabaseSync(job.file, { readOnly: true, timeout: 2000, returnArrays: true });
  } catch (e) {
    return { ok: false, error: 'база не открылась: ' + e.message };
  }
  try {
    let tables;
    try {
      tables = db.prepare("SELECT name, type FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name").all().map((r) => ({ name: r[0], kind: r[1] === 'view' ? 'view' : 'table', rows: null }));
    } catch (e) {
      return { ok: false, error: /not a database|file is encrypted/i.test(e.message) ? 'это не база SQLite (или она зашифрована)' : 'база не читается: ' + e.message };
    }
    if (!Array.isArray(db.prepare('SELECT 1').get())) return { ok: false, error: 'на этой версии Node (' + process.version + ') базы SQLite не читаются — обнови Node до 24' };
    const count = (t) => {
      try {
        t.rows = Number(db.prepare('SELECT count(*) FROM ' + q(t.name)).get()[0]);
      } catch {
        /* a virtual table of a missing module: no count */
      }
    };
    const single = job.mode === 'cell';
    if (single && (!Number.isSafeInteger(job.row) || job.row < 0 || job.row >= job.max)) return { ok: false, error: 'Нет такой строки' };
    if (job.sql === undefined) {
      const name = job.table && tables.some((t) => t.name === job.table) ? job.table : tables[0] ? tables[0].name : null;
      if (job.table && name !== job.table) return { ok: false, error: 'таблицы «' + job.table + '» в базе нет' };
      if (!name) return { ok: true, data: { tables, table: null, columns: [], rows: [], offset: 0, total: 0 } };
      const source = ' FROM ' + q(name);
      const info = db.prepare('SELECT *' + source + ' LIMIT 0').columns();
      const columns = info.map(c => c.name ?? '');
      const t = tables.find(x => x.name === name);
      if ((job.sort !== undefined && !columns[job.sort]) || (single && job.column !== undefined && !columns[job.column]))
        return { ok: false, error: 'Нет такого столбца' };
      let where = '';
      if (job.search) {
        const needle = job.search.toLowerCase();
        db.function('qed_contains', { useBigIntArguments: true }, v =>
          Number(v !== null && !(v instanceof Uint8Array) && String(v).toLowerCase().includes(needle)));
        where = ' WHERE ' + columns.map(c => 'qed_contains(' + q(c) + ')').join(' OR ');
      }
      let order = '';
      if (job.sort !== undefined) {
        order = ' ORDER BY ' + q(columns[job.sort]) + (job.desc ? ' DESC' : ' ASC') + ' NULLS LAST';
        if (t.kind === 'table') {
          const alias = ['_rowid_', 'rowid', 'oid'].find(a => !columns.some(c => c.toLowerCase() === a));
          if (alias) {
            try { db.prepare('SELECT ' + alias + source + ' LIMIT 0'); order += ', ' + alias; }
            catch { /* WITHOUT ROWID tables already scan in primary key order */ }
          }
        }
      }
      const stmt = db.prepare('SELECT *' + source + where + order + ' LIMIT ? OFFSET ?');
      stmt.setReadBigInts(true);
      const offset = job.offset + (single ? job.row : 0);
      const r = collect(stmt.iterate(single ? 1 : job.limit, offset), job.limit);
      if (!r) return { ok: false, error: TOO_BIG };
      const data = { tables, table: name, columns, rows: r.rows, offset, total: null };
      if (r.clipped) data.clipped = r.clipped;
      if (single) return { ok: true, data };
      if (job.meta) {
        data.types = info.map(c => c.type || '');
        const pragma = p => db.prepare('PRAGMA ' + p + '(' + q(name) + ')').all();
        data.schema = {
          create: db.prepare('SELECT sql FROM sqlite_schema WHERE name=? AND type=?').get(name,t.kind)?.[0] || '',
          columns: pragma('table_info').map(x => [x[1],x[2],x[3]?'NOT NULL':'',x[4]===null?'':'DEFAULT '+x[4],x[5]?'PRIMARY KEY':''].filter(Boolean).join(' ')),
          keys: pragma('foreign_key_list').map(x => x[3] + ' → ' + x[2] + '.' + (x[4] || 'PRIMARY KEY')),
          indexes: pragma('index_list').map(x => (x[2]?'UNIQUE ':'') + x[1]),
        };
      }
      if (t.kind === 'table') count(t);
      data.total = where ? Number(db.prepare('SELECT count(*)' + source + where).get()[0]) : t.rows;
      const started = Date.now();
      if (!job.full) for (const o of tables) if (o !== t && o.kind === 'table' && Date.now() - started <= COUNT_MS) count(o);
      return { ok: true, data };
    }
    const sql = String(job.sql).trim();
    if (!sql) return { ok: false, error: 'запрос пустой' };
    if (/\battach\b|\bload_extension\b|\bvacuum\b/i.test(sql)) return { ok: false, error: 'такой запрос здесь не выполняется: база открыта только для чтения' };
    let stmt;
    try {
      stmt = db.prepare(sql);
    } catch (e) {
      return { ok: false, error: 'запрос не разобран: ' + e.message };
    }
    try {
      stmt.setReadBigInts(true);
      const columns = stmt.columns().map((c) => c.name ?? '');
      if (single && job.column !== undefined && job.column >= columns.length) return { ok: false, error: 'Нет такого столбца' };
      const r = collect(stmt.iterate(), job.max);
      if (!r) return { ok: false, error: TOO_BIG };
      return { ok: true, data: { tables, table: null, columns, rows: r.rows, offset: 0, total: r.n, clipped: r.clipped, types: job.meta ? stmt.columns().map(c => c.type || '') : undefined } };
    } catch (e) {
      return { ok: false, error: /readonly/i.test(e.message) ? 'база открыта только для чтения: изменения здесь не делаются' : 'запрос не выполнен: ' + e.message };
    }
  } catch (e) {
    return { ok: false, error: 'база не читается: ' + e.message };
  } finally {
    try { db.close(); } catch {}
  }
};
let input = '';
let job;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  job = JSON.parse(input);
  process.stdout.write(JSON.stringify(run()));
});
`;

let running = 0;
const waiting: Array<(got: boolean) => void> = [];

/**
 * Runs a read of a base in a process of its own, at most `timeMs`; the answer — the rows, or why not (for a person). At
 * most DB_RUNNING_MAX run at once, the rest wait their turn (the time counts from the start); `signal` — the asker went
 * away (closed the window): a waiting read is dropped, a running one is killed.
 */
export async function readDb(job: DbJob, timeMs = DB_TIME_MS, signal?: AbortSignal): Promise<DbResult> {
  if (running >= DB_RUNNING_MAX) {
    if (waiting.length >= DB_QUEUE_MAX) return { ok: false, error: 'базы сейчас читаются другими окнами — повтори через пару секунд' };
    let go!: (got: boolean) => void;
    const turn = new Promise<boolean>((r) => (go = r));
    waiting.push(go);
    const gone = () => {
      const i = waiting.indexOf(go);
      if (i < 0) return;
      waiting.splice(i, 1);
      go(false);
    };
    signal?.addEventListener('abort', gone, { once: true });
    const got = await turn;
    signal?.removeEventListener('abort', gone);
    if (!got) return { ok: false, error: 'чтение базы отменено' };
    // the place was handed over by the read that ended: `running` already counts it
  } else running++;
  try {
    if (signal?.aborted) return { ok: false, error: 'чтение базы отменено' };
    return await runReader(job, timeMs, signal);
  } finally {
    const next = waiting.shift();
    if (next) next(true);
    else running--;
  }
}

function runReader(job: DbJob, timeMs: number, signal?: AbortSignal): Promise<DbResult> {
  const data = { ...job, max: CHAT_DB_QUERY_ROWS_MAX, offset: clampInt(job.offset ?? 0, 0, Number.MAX_SAFE_INTEGER),
    limit: clampInt(job.limit ?? CHAT_DB_ROWS_MAX, 1, CHAT_DB_ROWS_MAX) };
  return new Promise((resolve) => {
    let done = false;
    const child = spawn(process.execPath, ['--no-warnings', '--max-old-space-size=512', '-e', READER], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const finish = (r: DbResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (child.exitCode === null) child.kill();
      resolve(r);
    };
    const cancel = () => finish({ ok: false, error: 'чтение базы отменено' });
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => finish({ ok: false, error: `чтение базы шло дольше ${Math.round(timeMs / 1000)} с — остановлено: сузь запрос (WHERE, LIMIT)` }), timeMs);
    const out: Buffer[] = [];
    let size = 0;
    let err = '';
    child.stdout.on('data', (c: Buffer) => {
      size += c.length;
      if (size > OUT_MAX) return finish({ ok: false, error: TOO_BIG });
      out.push(c);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c: string) => {
      if (err.length < 4000) err += c;
    });
    child.on('error', (e: Error) => finish({ ok: false, error: `база не прочиталась: ${e.message}` }));
    child.on('close', () => {
      try {
        finish(JSON.parse(Buffer.concat(out).toString('utf8')) as DbResult);
      } catch {
        const why = err.trim().split(/\r?\n/).find((l) => /Error/.test(l)) ?? err.trim().split(/\r?\n/)[0];
        finish({ ok: false, error: `база не прочиталась${why ? `: ${why.slice(0, 300)}` : ''}` });
      }
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(JSON.stringify(data));
  });
}

function clampInt(v: number, min: number, max: number): number {
  return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : min;
}
