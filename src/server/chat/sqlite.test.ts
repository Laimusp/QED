import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { readDb } from './sqlite.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-sqlite-'));
const file = path.join(dir, 'a.db');
const w = new DatabaseSync(file);
w.exec("CREATE TABLE t(n INTEGER, s TEXT); INSERT INTO t VALUES (9007199254740993, 'x'), (2, NULL);");
w.close();
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('readDb (T-309): a SQLite base of the chat read in a process of its own', () => {
  it('a number past 2^53 comes as text, NULL as null', async () => {
    const r = await readDb({ mode: 'table', file, offset: 0, limit: 10 });
    expect(r).toEqual({ ok: true, data: { tables: [{ name: 't', kind: 'table', rows: 2 }], table: 't', columns: ['n', 's'], rows: [['9007199254740993', 'x'], [2, null]], offset: 0, total: 2 } });
  });

  it('reads the sorted, filtered row and full values in the same order, including query results', async () => {
    const pathDb = path.join(dir, 'rows.db');
    const base = new DatabaseSync(pathDb);
    base.exec('CREATE TABLE cards(id INTEGER PRIMARY KEY, title TEXT, n INT REFERENCES cards(id)); CREATE INDEX ordered ON cards(n)');
    const title = 'Маяк'.repeat(650);
    const insert = base.prepare('INSERT INTO cards VALUES (?, ?, ?)');
    insert.run(1, 'Маяк', null);
    insert.run(2, title, 1);
    insert.run(3, 'Порт', 1);
    base.close();
    const ask = { file: pathDb, sort: 2, desc: true, search: 'маЯК', offset: 0, limit: 2 };
    expect(await readDb({ ...ask, mode: 'table', meta: true })).toMatchObject({ ok: true, data: {
      clipped: [[0, 1]], total: 2, types: ['INTEGER','TEXT','INT'], schema: { keys: ['n → cards.id'], indexes: ['ordered'] },
      rows: [[2, title.slice(0,2000) + '…', 1], [1, 'Маяк', null]],
    } });
    expect(await readDb({ ...ask, mode: 'cell', row: 0, column: 1 })).toMatchObject({ ok:true, data:{ rows:[[title]] } });
    expect(await readDb({ file: pathDb, mode: 'cell', sql: 'SELECT title FROM cards ORDER BY id', row: 1, column: 0 })).toMatchObject({ ok:true, data:{ rows:[[title]] } });
    expect(await readDb({ ...ask, mode: 'table', sort: 3 })).toMatchObject({ ok:false });
  });

  it('a query that never ends is stopped at the time limit, the board gets why at once', async () => {
    const t0 = Date.now();
    const r = await readDb({ mode: 'query', file, sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c' }, 800);
    expect(r).toEqual({ ok: false, error: 'чтение базы шло дольше 1 с — остановлено: сузь запрос (WHERE, LIMIT)' });
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('a query counts no tables (a long count would eat its time): their rows are null', async () => {
    const r = await readDb({ mode: 'query', file, sql: 'SELECT s FROM t' });
    expect(r).toEqual({ ok: true, data: { tables: [{ name: 't', kind: 'table', rows: null }], table: null, columns: ['s'], rows: [['x'], [null]], offset: 0, total: 2 } });
  });

  it('rows of too many bytes are stopped in the reader, not sent whole', async () => {
    const wide = Array.from({ length: 6 }, (_, i) => `hex(zeroblob(1000)) c${i}`).join(', ');
    const r = await readDb({ mode: 'query', file, sql: `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 2000) SELECT ${wide} FROM n` });
    expect(r).toEqual({ ok: false, error: 'ответ базы слишком большой — сузь запрос (меньше столбцов, LIMIT)' });
  });

  it('the asker went away: a running read is killed at once', async () => {
    const stop = new AbortController();
    const t0 = Date.now();
    setTimeout(() => stop.abort(), 200);
    const r = await readDb({ mode: 'query', file, sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c' }, 30_000, stop.signal);
    expect(r).toEqual({ ok: false, error: 'чтение базы отменено' });
    expect(Date.now() - t0).toBeLessThan(15_000);
  });

  it('two reads run at once, the next ones wait their turn', async () => {
    const forever = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c';
    const c1 = new AbortController();
    const c2 = new AbortController();
    const order: string[] = [];
    const p1 = readDb({ mode: 'query', file, sql: forever }, 30_000, c1.signal).then((r) => (order.push('slow1'), r));
    const p2 = readDb({ mode: 'query', file, sql: forever }, 30_000, c2.signal).then((r) => (order.push('slow2'), r));
    // Both concurrency slots are synchronously occupied: fast queries 3 and 4 must wait in the queue.
    const p3 = readDb({ mode: 'query', file, sql: 'SELECT s FROM t' }, 30_000).then((r) => (order.push('fast3'), r));
    const p4 = readDb({ mode: 'query', file, sql: 'SELECT s FROM t' }, 30_000).then((r) => (order.push('fast4'), r));
    try {
      await new Promise((r) => setTimeout(r, 150));
      expect(order).toEqual([]);
      // Releasing slot 1 lets queued fast queries 3 and 4 run in order while slow2 still occupies slot 2.
      c1.abort();
      const [r1, r3, r4] = await Promise.all([p1, p3, p4]);
      expect(r1).toEqual({ ok: false, error: 'чтение базы отменено' });
      expect(r3.ok).toBe(true);
      expect(r4.ok).toBe(true);
      expect(order).toEqual(['slow1', 'fast3', 'fast4']);
    } finally {
      c1.abort();
      c2.abort();
    }
    const r2 = await p2;
    expect(r2).toEqual({ ok: false, error: 'чтение базы отменено' });
    expect(order).toEqual(['slow1', 'fast3', 'fast4', 'slow2']);
  });

  it('a file that is gone or no base — why, for a person', async () => {
    expect(await readDb({ mode: 'table', file: path.join(dir, 'нет.db'), offset: 0, limit: 10 })).toMatchObject({ ok: false, error: expect.stringMatching(/^база не открылась: /) });
    const text = path.join(dir, 'a.txt');
    fs.writeFileSync(text, 'hello, this is plainly not a database file at all, long enough to have a header');
    expect(await readDb({ mode: 'table', file: text, offset: 0, limit: 10 })).toEqual({ ok: false, error: 'это не база SQLite (или она зашифрована)' });
  });
});
