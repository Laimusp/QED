import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexRollout, codexRolloutSegment, stripWinExtended } from './journal.js';

const TID = 'dddddddd-0000-4000-8000-000000500076';
const B1 = 'dddddddd-0000-4000-8000-000000500077';
const B2 = 'dddddddd-0000-4000-8000-000000500078';

describe('shared journal Codex rollout lookup (T-326)', () => {
  let home: string;
  let dayDir: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-journal-test-'));
    dayDir = path.join(home, 'sessions', '2026', '12', '18');
    fs.mkdirSync(dayDir, { recursive: true });
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('stripWinExtended normalizes both drive paths and UNC paths on Windows', () => {
    if (process.platform === 'win32') {
      expect(stripWinExtended('\\\\?\\C:\\Users\\dev\\a.jsonl')).toBe('C:\\Users\\dev\\a.jsonl');
      expect(stripWinExtended('\\\\?\\UNC\\server\\share\\a.jsonl')).toBe('\\\\server\\share\\a.jsonl');
      expect(stripWinExtended('\\\\?\\unc\\host\\dir\\b.jsonl')).toBe('\\\\host\\dir\\b.jsonl');
    } else {
      expect(stripWinExtended('/tmp/a.jsonl')).toBe('/tmp/a.jsonl');
    }
  });

  it('codexRollout prefers active branch from state_*.sqlite while codexRolloutSegment resolves each physical segment by UUID', () => {
    const root = path.join(dayDir, `rollout-2026-12-18T10-00-00-${TID}.jsonl`);
    const branch1 = path.join(dayDir, `rollout-2026-12-18T10-05-00-${TID}_${B1}.jsonl`);
    const branch2 = path.join(dayDir, `rollout-2026-12-18T10-10-00-${TID}_${B2}.jsonl`);
    fs.writeFileSync(root, '{}\n');
    fs.writeFileSync(branch1, '{}\n');
    fs.writeFileSync(branch2, '{}\n');

    const env = { CODEX_HOME: home };
    // Without SQLite, codexRollout resolves the base rollout file
    expect(codexRollout(TID, env)).toBe(root);

    // With state_5.sqlite pointing to branch2 (with Windows \\?\ prefix on win32), codexRollout returns branch2!
    const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL);');
    const storedPath = process.platform === 'win32' ? `\\\\?\\${branch2}` : branch2;
    db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(TID, storedPath);
    db.close();

    expect(codexRollout(TID, env)).toBe(branch2);
    // Physical segment lookup by UUID never loops back to branch2 when resolving root or branch1!
    expect(codexRolloutSegment(TID, env)).toBe(root);
    expect(codexRolloutSegment(B1, env)).toBe(branch1);
    expect(codexRolloutSegment(B2, env)).toBe(branch2);
  });

  it('Ж1: codexRollout refuses to fall back to stale root on SQLite error, missing branch file, or ambiguous same-thread branches without DB', () => {
    const root = path.join(dayDir, `rollout-2026-12-18T10-00-00-${TID}.jsonl`);
    const branch1 = path.join(dayDir, `rollout-2026-12-18T10-05-00-${TID}_${B1}.jsonl`);
    fs.writeFileSync(root, JSON.stringify({ type: 'session_meta', payload: { id: TID } }) + '\n', 'utf8');
    fs.writeFileSync(branch1, JSON.stringify({ type: 'session_meta', payload: { id: TID } }) + '\n', 'utf8');
    const env = { CODEX_HOME: home };

    // 1) No DB, but a same-thread branch file exists on disk -> refuse ambiguous fallback to stale root!
    expect(codexRollout(TID, env)).toBeNull();

    // 2) Forked child thread with its OWN `session_meta.payload.id === B1` (not TID) -> root is NOT ambiguous!
    fs.writeFileSync(branch1, JSON.stringify({ type: 'session_meta', payload: { id: B1 } }) + '\n', 'utf8');
    expect(codexRollout(TID, env)).toBe(root);
    expect(codexRollout(B1, env)).toBe(branch1);

    // 3) state_5.sqlite exists with missing `threads` table (SQLite error) -> returns null (never stale root!)
    const dbPath = path.join(home, 'state_5.sqlite');
    {
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE other (x INTEGER);');
      db.close();
    }
    expect(codexRollout(TID, env)).toBeNull();

    // 4) state_5.sqlite points to a missing/deleted branch file -> returns null (never stale root!)
    fs.rmSync(dbPath, { force: true });
    {
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL);');
      db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(TID, path.join(dayDir, `rollout-missing-${TID}_${B2}.jsonl`));
      db.close();
    }
    expect(codexRollout(TID, env)).toBeNull();
  });

  it('Ж1 cross-date: refuses stale root from 2026/12/17 when a same-thread branch exists in 2026/12/18 and SQLite has no row', () => {
    const prevDay = path.join(home, 'sessions', '2026', '12', '17');
    fs.mkdirSync(prevDay, { recursive: true });
    const rootOldDay = path.join(prevDay, `rollout-2026-12-17T23-55-00-${TID}.jsonl`);
    const branchNextDay = path.join(dayDir, `rollout-2026-12-18T00-05-00-${TID}_${B1}.jsonl`);
    fs.writeFileSync(rootOldDay, JSON.stringify({ type: 'session_meta', payload: { id: TID } }) + '\n', 'utf8');
    fs.writeFileSync(branchNextDay, JSON.stringify({ type: 'session_meta', payload: { id: TID } }) + '\n', 'utf8');
    const env = { CODEX_HOME: home };

    // Empty state_5.sqlite (row deleted) -> must scan ALL date folders and return null instead of stale root from 12/17!
    const dbPath = path.join(home, 'state_5.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL);');
    db.close();
    expect(codexRollout(TID, env)).toBeNull();
  });
});
