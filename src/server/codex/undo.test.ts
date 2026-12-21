import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CodexHistory } from './chat.js';
import { changesAfterCut, changesAfterItem, changesFrom, fileHash, itemChanges, parseHunks, planRestore, readFile, reverseDiff, writeRestore, type FileChange } from './undo.js';

describe('a unified diff applied backwards', () => {
  it('the edit of the live recording 18.11: «hello» without an end of line → «world» with one', () => {
    // fixtures/codex/rich.jsonl: apply_patch over a file a command wrote without a newline
    expect(reverseDiff('world\n', '@@ -1 +1 @@\n-hello\n\\ No newline at end of file\n+world\n')).toBe('hello');
  });

  it('the diffs of the live check 18.11 (codex-cli 0.170): a CRLF file keeps its \\r in the diff, 3 lines of context', () => {
    expect(reverseDiff('one\r\nTWO\r\nthree\r\n', '@@ -1,3 +1,3 @@\n one\r\n-two\r\n+TWO\r\n three\r\n')).toBe('one\r\ntwo\r\nthree\r\n');
    expect(reverseDiff('alpha\nBETA\ngamma\n', '@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n')).toBe('alpha\nbeta\ngamma\n');
  });

  it('hunks with context, in a longer file; the lines around them stay', () => {
    const after = 'a\nb\nX\nd\ne\nf\ng\nh\nY\nZ\nj\n';
    const diff = '@@ -2,3 +2,3 @@\n b\n-c\n+X\n d\n@@ -8,3 +8,4 @@\n h\n-i\n+Y\n+Z\n j\n';
    expect(reverseDiff(after, diff)).toBe('a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n');
  });

  it('lines added to an empty side and lines removed (an empty new side sits after its line)', () => {
    expect(reverseDiff('a\nb\nc\n', '@@ -1,0 +2 @@\n+b\n')).toBe('a\nc\n');
    expect(reverseDiff('a\nc\n', '@@ -2 +1,0 @@\n-b\n')).toBe('a\nb\nc\n');
    expect(reverseDiff('', '@@ -1,2 +0,0 @@\n-a\n-b\n')).toBe('a\nb\n');
  });

  it('a CRLF file: the diff without \\r matches, the lines come back with CRLF', () => {
    expect(reverseDiff('a\r\nNEW\r\nc\r\n', '@@ -1,3 +1,3 @@\n a\n-b\n+NEW\n c\n')).toBe('a\r\nb\r\nc\r\n');
    // the diff kept the \r: the same bytes back
    expect(reverseDiff('a\r\nNEW\nc\r\n', '@@ -1,3 +1,3 @@\n a\r\n-b\r\n+NEW\n c\r\n')).toBe('a\r\nb\r\nc\r\n');
  });

  it('a file not as the edit left it: null', () => {
    const diff = '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n';
    expect(reverseDiff('a\nB\nc\n', diff)).toBe('a\nb\nc\n');
    expect(reverseDiff('a\nB edited\nc\n', diff)).toBeNull();
    // a line put above it: the hunk is not where the diff puts it
    expect(reverseDiff('new\na\nB\nc\n', diff)).toBeNull();
    expect(reverseDiff('a\nB\n', diff)).toBeNull();
    // the end of line of the last line counts
    expect(reverseDiff('a\nB\nc', diff)).toBeNull();
  });

  it('a diff that does not read: null; an empty one changes nothing', () => {
    expect(parseHunks('garbage')).toBeNull();
    expect(parseHunks('@@ -1,2 +1,2 @@\n a\n-b\n')).toBeNull(); // cut short: the counts do not match
    expect(reverseDiff('x\n', 'nonsense\n')).toBeNull();
    expect(reverseDiff('x\n', '')).toBe('x\n');
    expect(parseHunks('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n')).toHaveLength(1);
  });
});

describe('the edits of the turns a rewind drops', () => {
  const cwd = path.resolve('/proj');
  const edit = (id: string, file: string, status = 'completed', startedAtMs = 0) => ({
    type: 'fileChange',
    id,
    status,
    startedAtMs,
    changes: [{ path: file, kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-a\n+b\n' }],
  });

  it('only applied edits of the turn and those after it, oldest first; relative paths from the folder', () => {
    const h: CodexHistory = {
      turns: [{ id: 't1', status: 'completed' }, { id: 't2', status: 'completed' }, { id: 't3', status: 'completed' }],
      items: [
        { turnId: 't1', item: edit('e1', 'one.txt') },
        { turnId: 't3', item: edit('e4', 'four.txt', 'completed', 30) },
        { turnId: 't2', item: edit('e2', 'two.txt', 'completed', 20) },
        { turnId: 't2', item: edit('e3', 'three.txt', 'failed', 25) },
        { turnId: 't2', item: { type: 'commandExecution', id: 'c1', status: 'completed' } },
      ],
    };
    const c = changesFrom(h, 't2', cwd);
    expect(c.map((x) => x.item)).toEqual(['e2', 'e4']);
    expect(c[0].path).toBe(path.join(cwd, 'two.txt'));
    expect(changesFrom(h, 'nope', cwd)).toEqual([]);
  });

  it('the kinds of a change: add, delete, update with its move', () => {
    const item = {
      type: 'fileChange',
      id: 'e',
      status: 'completed',
      changes: [
        { path: 'a', kind: { type: 'add' }, diff: 'x\n' },
        { path: 'b', kind: { type: 'delete' }, diff: 'y\n' },
        { path: 'c', kind: { type: 'update', move_path: 'd' }, diff: '' },
        { path: 'e', kind: { type: 'weird' }, diff: '' },
      ],
    };
    expect(itemChanges(item, cwd).map((c) => [c.kind, path.basename(c.path), c.move && path.basename(c.move)])).toEqual([
      ['add', 'a', null],
      ['delete', 'b', null],
      ['update', 'c', 'd'],
    ]);
  });

  it('T-326: mid-turn cut drops only edits strictly after the cut point (including multi-file <id>:<n> and steer)', () => {
    const multiEdit = {
      type: 'fileChange',
      id: 'e1',
      status: 'completed',
      startedAtMs: 10,
      changes: [
        { path: 'a.txt', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-a\n+A\n' },
        { path: 'x.txt', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-x\n+X\n' },
      ],
    };
    const h: CodexHistory = {
      turns: [{ id: 't1', status: 'completed' }, { id: 't2', status: 'completed' }, { id: 't3', status: 'completed' }],
      items: [
        { turnId: 't1', item: edit('e0', 'zero.txt', 'completed', 1) },
        { turnId: 't2', item: { type: 'userMessage', id: 'u2a', startedAtMs: 5 } },
        { turnId: 't2', item: multiEdit },
        { turnId: 't2', item: { type: 'agentMessage', id: 'm2mid', startedAtMs: 15, text: 'halfway' } },
        { turnId: 't2', item: { type: 'userMessage', id: 'u2steer', startedAtMs: 18 } },
        { turnId: 't2', item: edit('e2', 'b.txt', 'completed', 20) },
        { turnId: 't3', item: edit('e3', 'c.txt', 'completed', 30) },
      ],
    };
    // Rewind to multi-file edit e1:0 → e1 stays, e2 and e3 are undone
    expect(changesAfterItem(h, 't2', 'e1:0', false, cwd).map((c) => c.item)).toEqual(['e2', 'e3']);
    // Rewind to mid-turn text m2mid → e1 stays, e2 and e3 are undone
    expect(changesAfterItem(h, 't2', 'm2mid', false, cwd).map((c) => c.item)).toEqual(['e2', 'e3']);
    // Rewind to steer message u2steer → e1 before steer stays, e2 and e3 are undone
    expect(changesAfterItem(h, 't2', 'u2steer', true, cwd).map((c) => c.item)).toEqual(['e2', 'e3']);
    // Rewind to e2 → only e3 in later turn is undone
    expect(changesAfterItem(h, 't2', 'e2', false, cwd).map((c) => c.item)).toEqual(['e3']);
    // Direct keptItemIds set (from rollout cut): e1 kept, e2 and e3 dropped
    expect(changesAfterCut(h, 't2', new Set(['u2a', 'e1', 'm2mid']), cwd).map((c) => c.item)).toEqual(['e2', 'e3']);
    // Cut to empty conversation: all edits across all turns are undone
    expect(changesAfterCut(h, null, new Set(), cwd).map((c) => c.item)).toEqual(['e0', 'e1', 'e1', 'e2', 'e3']);
  });
});

describe('the plan of a rewind', () => {
  const at = (p: string) => path.resolve('/w', p);
  const files = (state: Record<string, string | null>) => async (file: string) => {
    const k = Object.keys(state).find((x) => at(x) === file);
    const t = k === undefined ? null : state[k];
    return t === null ? null : { text: t, hash: fileHash(Buffer.from(t))! };
  };
  const upd = (item: string, p: string, diff: string, move: string | null = null): FileChange => ({ item, path: at(p), kind: 'update', diff, move: move && at(move) });

  it('edits of one file in several turns go back to the file before the first', async () => {
    const plan = await planRestore([upd('e1', 'f', '@@ -1 +1 @@\n-a\n+b\n'), upd('e2', 'f', '@@ -1 +1 @@\n-b\n+c\n')], files({ f: 'c\n' }));
    expect([...plan.writes]).toEqual([[at('f'), 'a\n']]);
    expect(plan.kept).toEqual([]);
  });

  it('an added file goes, a deleted one comes back, a moved one moves back', async () => {
    const plan = await planRestore(
      [
        { item: 'e1', path: at('new.txt'), kind: 'add', diff: 'hi\n', move: null },
        { item: 'e2', path: at('old.txt'), kind: 'delete', diff: 'bye\n', move: null },
        upd('e3', 'from.txt', '@@ -1 +1 @@\n-x\n+y\n', 'to.txt'),
      ],
      files({ 'new.txt': 'hi\n', 'to.txt': 'y\n' }),
    );
    expect(new Map(plan.writes)).toEqual(
      new Map([
        [at('new.txt'), null],
        [at('old.txt'), 'bye\n'],
        [at('from.txt'), 'x\n'],
        [at('to.txt'), null],
      ]),
    );
  });

  it('a file changed since Codex left it stays and is named; the others go back', async () => {
    const plan = await planRestore([upd('e1', 'mine.txt', '@@ -1 +1 @@\n-a\n+b\n'), upd('e2', 'ok.txt', '@@ -1 +1 @@\n-a\n+b\n')], files({ 'mine.txt': 'person\n', 'ok.txt': 'b\n' }));
    expect([...plan.writes]).toEqual([[at('ok.txt'), 'a\n']]);
    expect(plan.kept).toEqual([at('mine.txt')]);
  });

  it('a change the server saw: the whole file must be as Codex left it, not only the hunks', async () => {
    const after = 'b\nmore\n';
    const changes = [upd('e1', 'f', '@@ -1,2 +1,2 @@\n-a\n+b\n more\n')];
    const seenAfter = fileHash(Buffer.from(after));
    // the hunks match either way; the person's line below them is seen by the hash
    expect((await planRestore(changes, files({ f: after }), () => seenAfter)).writes.size).toBe(1);
    const plan = await planRestore(changes, files({ f: 'b\nmore\nperson\n' }), () => seenAfter);
    expect(plan.writes.size).toBe(0);
    expect(plan.kept).toEqual([at('f')]);
  });

  it('a person re-made a file Codex deleted, or deleted one it made: they stay', async () => {
    const plan = await planRestore(
      [
        { item: 'e1', path: at('gone.txt'), kind: 'delete', diff: 'x\n', move: null },
        { item: 'e2', path: at('made.txt'), kind: 'add', diff: 'y\n', move: null },
      ],
      files({ 'gone.txt': 'again\n' }),
    );
    expect(plan.writes.size).toBe(0);
    expect(plan.kept.sort()).toEqual([at('gone.txt'), at('made.txt')].sort());
  });

  it('a file that does not read as UTF-8 text stays', async () => {
    const plan = await planRestore([upd('e1', 'f', '@@ -1 +1 @@\n-a\n+b\n')], async () => undefined);
    expect(plan.kept).toEqual([at('f')]);
  });
});

describe('the files written', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-undo-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('writes, removes, makes the folder; undo puts every file back as it was', async () => {
    const a = path.join(dir, 'a.txt');
    const b = path.join(dir, 'b.txt');
    const c = path.join(dir, 'sub', 'c.txt');
    fs.writeFileSync(a, 'after-a\r\n');
    fs.writeFileSync(b, 'made by codex');
    const r = await writeRestore(new Map([[a, 'before-a\r\n'], [b, null], [c, 'deleted-c\n']]));
    expect(fs.readFileSync(a, 'utf8')).toBe('before-a\r\n');
    expect(fs.existsSync(b)).toBe(false);
    expect(fs.readFileSync(c, 'utf8')).toBe('deleted-c\n');
    await r.undo();
    expect(fs.readFileSync(a, 'utf8')).toBe('after-a\r\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('made by codex');
    expect(fs.existsSync(c)).toBe(false);
  });

  it('a write that fails puts back those before it and names the file', async () => {
    const a = path.join(dir, 'a.txt');
    fs.writeFileSync(a, 'after');
    // a folder where a file should be written: the write fails
    const bad = path.join(dir, 'folder');
    fs.mkdirSync(bad);
    await expect(writeRestore(new Map([[a, 'before'], [bad, 'x']]))).rejects.toThrow(bad);
    expect(fs.readFileSync(a, 'utf8')).toBe('after');
  });

  it('reads a UTF-8 text with its hash; another encoding is not a text; no file — null', async () => {
    const t = path.join(dir, 't.txt');
    fs.writeFileSync(t, '﻿привет\r\n');
    expect(await readFile(t)).toEqual({ text: '﻿привет\r\n', hash: fileHash(fs.readFileSync(t)) });
    const cp = path.join(dir, 'cp1251.txt');
    fs.writeFileSync(cp, Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]));
    expect(await readFile(cp)).toBeUndefined();
    expect(await readFile(path.join(dir, 'none.txt'))).toBeNull();
  });

  it('T-326: changesAfterCut collects strictly dropped FileChange items mid-turn, across later turns, and on empty cut', () => {
    const history = {
      turns: [
        { id: 't1', status: 'completed', startedAt: 1, completedAt: 2 },
        { id: 't2', status: 'completed', startedAt: 3, completedAt: 4 },
        { id: 't3', status: 'completed', startedAt: 5, completedAt: 6 },
      ],
      items: [
        { turnId: 't1', item: { type: 'fileChange', id: 'fc1', status: 'completed', changes: [{ path: 'a.txt', kind: { type: 'add' }, diff: '1' }] } },
        {
          turnId: 't2',
          item: {
            type: 'fileChange',
            id: 'fc2a',
            status: 'completed',
            changes: [
              { path: 'b1.txt', kind: { type: 'add' }, diff: '2a' },
              { path: 'b2.txt', kind: { type: 'add' }, diff: '2b' },
            ],
          },
        },
        { turnId: 't2', item: { type: 'fileChange', id: 'fc2b', status: 'completed', changes: [{ path: 'c.txt', kind: { type: 'add' }, diff: '2c' }] } },
        { turnId: 't3', item: { type: 'fileChange', id: 'fc3', status: 'completed', changes: [{ path: 'd.txt', kind: { type: 'add' }, diff: '3' }] } },
      ],
    };
    // Mid-turn cut inside t2 keeping fc2a (atomic multi-file) -> drops fc2b and fc3 only
    expect(changesAfterCut(history, 't2', new Set(['fc1', 'fc2a']), dir).map((c) => c.item)).toEqual(['fc2b', 'fc3']);
    // Empty cut (cutTurnId = null) -> drops ALL fileChanges across all turns
    expect(changesAfterCut(history, null, new Set(), dir).map((c) => c.item)).toEqual(['fc1', 'fc2a', 'fc2a', 'fc2b', 'fc3']);
  });
});
