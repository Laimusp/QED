import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { planRestore, readFile, writeRestore, type FileChange } from './undo.js';

describe('agent/undo concurrent user edit protection (T-326 K4)', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agent-undo-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('skips a file modified by the user between planRestore and writeRestore even when caller passes only plan.writes', async () => {
    const a = path.join(dir, 'a.txt');
    const b = path.join(dir, 'b.txt');
    fs.writeFileSync(a, 'after-a\n', 'utf8');
    fs.writeFileSync(b, 'after-b\n', 'utf8');

    const changes: FileChange[] = [
      { item: 'e1', path: a, kind: 'update', diff: '@@ -1 +1 @@\n-before-a\n+after-a\n', move: null },
      { item: 'e2', path: b, kind: 'update', diff: '@@ -1 +1 @@\n-before-b\n+after-b\n', move: null },
    ];
    const plan = await planRestore(changes, readFile);
    expect(plan.writes.size).toBe(2);
    expect(plan.expected.size).toBe(2);

    // User saves an edit to `a.txt` right before `writeRestore(plan.writes)` runs!
    fs.writeFileSync(a, 'USER CONCURRENT EDIT\n', 'utf8');

    // Call with ONLY `plan.writes` (same signature as `src/server/agy/rewind.ts`)
    const restored = await writeRestore(plan.writes);
    expect(restored.skipped).toEqual([a]);
    expect(fs.readFileSync(a, 'utf8')).toBe('USER CONCURRENT EDIT\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('before-b\n');
  });

  it('skips an entire move-linked file family when one side changes between planRestore and writeRestore', async () => {
    const oldP = path.join(dir, 'old.txt');
    const newP = path.join(dir, 'new.txt');
    fs.writeFileSync(newP, 'moved-content\n', 'utf8');

    const changes: FileChange[] = [
      { item: 'm1', path: oldP, kind: 'update', diff: '@@ -1 +1 @@\n-orig\n+moved-content\n', move: newP },
    ];
    const plan = await planRestore(changes, readFile);
    expect(plan.writes.size).toBe(2);

    // User creates `old.txt` concurrently before `writeRestore` runs
    fs.writeFileSync(oldP, 'user-created\n', 'utf8');

    const restored = await writeRestore(plan.writes);
    expect(restored.skipped.sort()).toEqual([newP, oldP].sort());
    expect(fs.readFileSync(oldP, 'utf8')).toBe('user-created\n');
    expect(fs.readFileSync(newP, 'utf8')).toBe('moved-content\n');
  });

  it('restored.undo() never overwrites a file edited by the user while the conversation rewind was in flight', async () => {
    const a = path.join(dir, 'a.txt');
    const b = path.join(dir, 'b.txt');
    fs.writeFileSync(a, 'after-a\n', 'utf8');
    fs.writeFileSync(b, 'after-b\n', 'utf8');

    const changes: FileChange[] = [
      { item: 'e1', path: a, kind: 'update', diff: '@@ -1 +1 @@\n-before-a\n+after-a\n', move: null },
      { item: 'e2', path: b, kind: 'update', diff: '@@ -1 +1 @@\n-before-b\n+after-b\n', move: null },
    ];
    const plan = await planRestore(changes, readFile);
    const restored = await writeRestore(plan.writes);
    expect(restored.skipped).toEqual([]);
    expect(fs.readFileSync(a, 'utf8')).toBe('before-a\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('before-b\n');

    // While conversation rewind is in flight, user saves `MY EDIT` into `a.txt`, then conversation rewind fails!
    fs.writeFileSync(a, 'MY EDIT\n', 'utf8');
    const conflicts = await restored.undo();
    expect(conflicts).toEqual([a]);
    // User's edit in `a.txt` is preserved, while untouched `b.txt` rolls back to `after-b\n`!
    expect(fs.readFileSync(a, 'utf8')).toBe('MY EDIT\n');
    expect(fs.readFileSync(b, 'utf8')).toBe('after-b\n');
  });

  it('КР5: concurrent user edit to destination file mid-move-group rolls back first file and skips the whole move group', async () => {
    const a = path.join(dir, 'a.txt');
    const b = path.join(dir, 'b.txt');
    fs.writeFileSync(b, 'after-move\n', 'utf8');

    const changes: FileChange[] = [
      { item: 'mv1', path: a, kind: 'update', diff: '@@ -1 +1 @@\n-before-move\n+after-move\n', move: b },
    ];
    const plan = await planRestore(changes, readFile);
    expect(plan.writes.size).toBe(2);

    // After `a.txt` is written, right before `b.txt` is deleted, simulate user saving `HUMAN\n` into `b.txt`!
    const restored = await writeRestore(plan.writes, plan.expected, {
      beforeFile: async (file) => {
        if (file === b) {
          expect(fs.existsSync(a)).toBe(true);
          fs.writeFileSync(b, 'HUMAN\n', 'utf8');
        }
      },
    });
    // `b.txt` MUST keep user's edit, `a.txt` MUST be rolled back to missing, and BOTH must be in `skipped`!
    expect(fs.readFileSync(b, 'utf8')).toBe('HUMAN\n');
    expect(fs.existsSync(a)).toBe(false);
    expect(restored.skipped.sort()).toEqual([a, b].sort());
    expect(restored.entries).toEqual([]);
  });

  it('КР6а: ENOSPC during atomic temp-file write leaves target file completely intact without truncation or stray temp files', async () => {
    const a = path.join(dir, 'a.txt');
    fs.writeFileSync(a, 'after-full-content\n', 'utf8');

    const changes: FileChange[] = [
      { item: 'e1', path: a, kind: 'update', diff: '@@ -1 +1 @@\n-before-content\n+after-full-content\n', move: null },
    ];
    const plan = await planRestore(changes, readFile);

    await expect(
      writeRestore(plan.writes, plan.expected, {
        writeTemp: async (tmp) => {
          // Simulate partial write into temp file followed by ENOSPC!
          await fs.promises.writeFile(tmp, 'be', 'utf8');
          const err = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException;
          err.code = 'ENOSPC';
          throw err;
        },
      }),
    ).rejects.toThrow(/ENOSPC/);

    // Original target file is byte-for-byte untouched and temp file was cleaned up!
    expect(fs.readFileSync(a, 'utf8')).toBe('after-full-content\n');
    expect(fs.readdirSync(dir)).toEqual(['a.txt']);
  });

  it('КР6б/В14: transient error on one file in undo() still restores all other files and allows a retry to finish the failed file', async () => {
    const f1 = path.join(dir, 'f1.txt');
    const f2 = path.join(dir, 'f2.txt');
    fs.writeFileSync(f1, 'after-1\n', 'utf8');
    fs.writeFileSync(f2, 'after-2\n', 'utf8');

    const changes: FileChange[] = [
      { item: 'e1', path: f1, kind: 'update', diff: '@@ -1 +1 @@\n-before-1\n+after-1\n', move: null },
      { item: 'e2', path: f2, kind: 'update', diff: '@@ -1 +1 @@\n-before-2\n+after-2\n', move: null },
    ];
    const plan = await planRestore(changes, readFile);

    let failF1 = true;
    const restored = await writeRestore(plan.writes, plan.expected, {
      rename: async (from, to) => {
        // Fail only during undo when restoring `f1.txt` (detected by `before-1` already written on disk)
        if (failF1 && to === f1 && fs.existsSync(f1) && fs.readFileSync(f1, 'utf8') === 'before-1\n') {
          const err = new Error('EPERM: file locked') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        }
        await fs.promises.rename(from, to);
      },
    });
    expect(fs.readFileSync(f1, 'utf8')).toBe('before-1\n');
    expect(fs.readFileSync(f2, 'utf8')).toBe('before-2\n');

    // First undo(): f1 fails with EPERM, yet f2 STILL restores to `after-2\n`!
    const failed1 = await restored.undo();
    expect(failed1).toEqual([f1]);
    expect(restored.undoErrors).toHaveLength(1);
    expect(restored.undoErrors![0].file).toBe(f1);
    expect(fs.readFileSync(f2, 'utf8')).toBe('after-2\n');
    expect(fs.readFileSync(f1, 'utf8')).toBe('before-1\n');

    // Clear the transient lock and retry undo() — f1 now finishes restoring!
    failF1 = false;
    const failed2 = await restored.undo();
    expect(failed2).toEqual([]);
    expect(restored.undoErrors).toEqual([]);
    expect(fs.readFileSync(f1, 'utf8')).toBe('after-1\n');
    expect(fs.readFileSync(f2, 'utf8')).toBe('after-2\n');
  });

  it('КР5/К3: re-verifies target hash before every rename retry on EBUSY in writeRestore AND during temp-write/retry in undo()', async () => {
    // Subcase 1: writeRestore rename hits EBUSY once; before retry, user saves `HUMAN\n` -> retry aborts, cleans temp, skips file!
    const a = path.join(dir, 'a.txt');
    fs.writeFileSync(a, 'after-a\n', 'utf8');
    const planA = await planRestore([{ item: 'e1', path: a, kind: 'update', diff: '@@ -1 +1 @@\n-before-a\n+after-a\n', move: null }], readFile);
    let renameCalls = 0;
    const resA = await writeRestore(planA.writes, planA.expected, {
      rename: async (from, to) => {
        renameCalls++;
        if (renameCalls === 1 && to === a) {
          fs.writeFileSync(a, 'HUMAN\n', 'utf8');
          const err = new Error('EBUSY: resource busy') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        await fs.promises.rename(from, to);
      },
    });
    expect(renameCalls).toBe(1);
    expect(resA.skipped).toEqual([a]);
    expect(fs.readFileSync(a, 'utf8')).toBe('HUMAN\n');
    expect(fs.readdirSync(dir)).toEqual(['a.txt']);

    // Subcase 2: undo() detects user edit made during writeTemp AND before EBUSY retry, preserving `MANUAL\n`!
    const b = path.join(dir, 'b.txt');
    const c = path.join(dir, 'c.txt');
    fs.writeFileSync(b, 'after-b\n', 'utf8');
    fs.writeFileSync(c, 'after-c\n', 'utf8');
    const planBC = await planRestore(
      [
        { item: 'e2', path: b, kind: 'update', diff: '@@ -1 +1 @@\n-before-b\n+after-b\n', move: null },
        { item: 'e3', path: c, kind: 'update', diff: '@@ -1 +1 @@\n-before-c\n+after-c\n', move: null },
      ],
      readFile,
    );
    let inUndo = false;
    let cBusyOnce = true;
    const resBC = await writeRestore(planBC.writes, planBC.expected, {
      writeTemp: async (tmp, bytes) => {
        await fs.promises.writeFile(tmp, bytes);
        if (inUndo && tmp.startsWith(`${b}.qed-undo-`)) {
          // User saves `MANUAL-B\n` while undo() is writing temp file for b.txt!
          fs.writeFileSync(b, 'MANUAL-B\n', 'utf8');
        }
      },
      rename: async (from, to) => {
        if (inUndo && to === c && cBusyOnce) {
          cBusyOnce = false;
          // User saves `MANUAL-C\n` right as first rename of c.txt fails with EBUSY!
          fs.writeFileSync(c, 'MANUAL-C\n', 'utf8');
          const err = new Error('EBUSY: locked') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        await fs.promises.rename(from, to);
      },
    });
    expect(fs.readFileSync(b, 'utf8')).toBe('before-b\n');
    expect(fs.readFileSync(c, 'utf8')).toBe('before-c\n');

    inUndo = true;
    const conflicts = await resBC.undo();
    expect(conflicts.sort()).toEqual([b, c].sort());
    expect(resBC.undoErrors).toEqual([]);
    expect(fs.readFileSync(b, 'utf8')).toBe('MANUAL-B\n');
    expect(fs.readFileSync(c, 'utf8')).toBe('MANUAL-C\n');
    expect(fs.readdirSync(dir).sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
  });

  it('КР6/К7: registers trashed file BEFORE readBytes(trash) so EIO on trash read immediately restores the original file', async () => {
    const added = path.join(dir, 'added.txt');
    fs.writeFileSync(added, 'created-content\n', 'utf8');
    const plan = await planRestore([{ item: 'a1', path: added, kind: 'add', diff: 'created-content\n', move: null }], readFile);

    await expect(
      writeRestore(plan.writes, plan.expected, {
        readBytes: async (file) => {
          if (file.includes('.qed-rm-')) {
            const err = new Error('EIO: i/o error reading trash') as NodeJS.ErrnoException;
            err.code = 'EIO';
            throw err;
          }
          try {
            return await fs.promises.readFile(file);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw e;
          }
        },
      }),
    ).rejects.toThrow(/EIO/);

    // Original file MUST be back at `added.txt` with zero `.qed-rm-*` left behind!
    expect(fs.readFileSync(added, 'utf8')).toBe('created-content\n');
    expect(fs.readdirSync(dir)).toEqual(['added.txt']);
  });

  it('Round 4: rollbackGroup and undoList never overwrite a concurrently recreated target on EBUSY retry when restoring .qed-rm-*', async () => {
    // 1) rollbackGroup: readBytes(trash) throws EIO -> rename(trash, added) hits EBUSY once while user writes `MANUAL\n`
    // at `added` -> next attempt aborts via checkBeforeAttempt, keeping BOTH `added` (`MANUAL\n`) and `.qed-rm-*`!
    const added = path.join(dir, 'recreated.txt');
    fs.writeFileSync(added, 'created-content\n', 'utf8');
    const plan = await planRestore([{ item: 'r1', path: added, kind: 'add', diff: 'created-content\n', move: null }], readFile);
    let rollbackBusyOnce = true;
    await expect(
      writeRestore(plan.writes, plan.expected, {
        readBytes: async (file) => {
          if (file.includes('.qed-rm-')) {
            const err = new Error('EIO: i/o error reading trash') as NodeJS.ErrnoException;
            err.code = 'EIO';
            throw err;
          }
          try {
            return await fs.promises.readFile(file);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw e;
          }
        },
        rename: async (from, to) => {
          if (from.includes('.qed-rm-') && to === added && rollbackBusyOnce) {
            rollbackBusyOnce = false;
            fs.writeFileSync(added, 'MANUAL\n', 'utf8');
            const err = new Error('EBUSY: resource busy') as NodeJS.ErrnoException;
            err.code = 'EBUSY';
            throw err;
          }
          await fs.promises.rename(from, to);
        },
      }),
    ).rejects.toThrow(/EIO.*успели появиться заново/);

    expect(fs.readFileSync(added, 'utf8')).toBe('MANUAL\n');
    const rmBackups = fs.readdirSync(dir).filter((f) => f.startsWith('recreated.txt.qed-rm-'));
    expect(rmBackups).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, rmBackups[0]), 'utf8')).toBe('created-content\n');

    // 2) undoList delete rollback: undo() moves `del.txt` (previously restored from a delete) to trash, detects concurrent
    // user edit inside trash, and tries to rename trash back to `del.txt`; EBUSY hits while user creates `MANUAL-2\n`
    // at `del.txt` -> retry aborts, keeping BOTH `MANUAL-2\n` and `.qed-rm-*`, reporting `del.txt` as unrestored!
    const delFile = path.join(dir, 'del.txt');
    const planDel = await planRestore([{ item: 'd1', path: delFile, kind: 'delete', diff: 'old-del\n', move: null }], readFile);
    let inUndo = false;
    let undoRollbackBusyOnce = true;
    const restored = await writeRestore(planDel.writes, planDel.expected, {
      rename: async (from, to) => {
        if (inUndo && from === delFile && to.includes('.qed-rm-')) {
          // Simulate user writing a brand new edit right before the move completes so trash hash != wroteHash
          fs.writeFileSync(delFile, 'USER-BEFORE-TRASH\n', 'utf8');
          await fs.promises.rename(from, to);
          return;
        }
        if (inUndo && from.includes('.qed-rm-') && to === delFile && undoRollbackBusyOnce) {
          undoRollbackBusyOnce = false;
          fs.writeFileSync(delFile, 'MANUAL-2\n', 'utf8');
          const err = new Error('EBUSY: resource busy') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        await fs.promises.rename(from, to);
      },
    });
    expect(fs.readFileSync(delFile, 'utf8')).toBe('old-del\n');

    inUndo = true;
    const conflicts = await restored.undo();
    expect(conflicts).toEqual([delFile]);
    expect(restored.undoErrors).toEqual([]);
    expect(fs.readFileSync(delFile, 'utf8')).toBe('MANUAL-2\n');
    const delBackups = fs.readdirSync(dir).filter((f) => f.startsWith('del.txt.qed-rm-'));
    expect(delBackups).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, delBackups[0]), 'utf8')).toBe('USER-BEFORE-TRASH\n');
  });
});
