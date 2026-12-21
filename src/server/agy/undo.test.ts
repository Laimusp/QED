import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { planRestore, readFile, writeRestore } from '../agent/undo.js';
import type { AgyStep } from './ls.js';
import { changesFrom, diffTexts, stepChange } from './undo.js';

const U = 'UNIFIED_DIFF_LINE_TYPE_UNCHANGED';
const D = 'UNIFIED_DIFF_LINE_TYPE_DELETE';
const I = 'UNIFIED_DIFF_LINE_TYPE_INSERT';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agyundo-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const uri = (name: string) => pathToFileURL(path.join(dir, name)).href;

/** agy's step of an edit as `GetCascadeTrajectory` gives it (shape from agy 1.5.14, 22.11): the diff of the whole file. */
function editStep(id: string, name: string, before: string, after: string): AgyStep {
  const a = before.split('\n');
  const b = after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const lines = [
    ...a.slice(0, head).map((t) => ({ text: t, type: U })),
    ...a.slice(head, a.length - tail).map((t) => ({ text: t, type: D })),
    ...b.slice(head, b.length - tail).map((t) => ({ text: t, type: I })),
    ...a.slice(a.length - tail).map((t) => ({ text: t, type: U })),
  ].map((l) => (l.text ? l : { type: l.type }));
  return {
    type: 'CORTEX_STEP_TYPE_CODE_ACTION',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { toolCall: { id, name: 'edit_file' } },
    codeAction: {
      actionSpec: { command: { isEdit: true, file: { absoluteUri: uri(name) } } },
      actionResult: { edit: { diff: { endLine: Math.max(a.length, b.length), unifiedDiff: { lines } }, absoluteUri: uri(name) } },
    },
  };
}

/** A new file written (`write_file`, live shape: no `endLine`, `createFile`). */
function createStep(id: string, name: string, content: string): AgyStep {
  return {
    type: 'CORTEX_STEP_TYPE_CODE_ACTION',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { toolCall: { id, name: 'write_file' } },
    codeAction: {
      actionSpec: { createFile: { path: { absoluteUri: uri(name) } } },
      actionResult: { edit: { diff: { unifiedDiff: { lines: content.split('\n').map((t) => (t ? { text: t, type: I } : { type: I })) } }, absoluteUri: uri(name), createFile: true } },
    },
  };
}

const user = (text: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }], userResponse: text } });

describe('agy edits from the steps of its conversation (T-254)', () => {
  it('the texts of a whole-file diff, byte for byte: CRLF, no line end at the end, the end of line after the last line', () => {
    const crlf = 'line 1\r\nline 2\r\nline 3\r\n';
    const s = editStep('c1', 'a.txt', crlf, crlf.replace('line 2', 'line two'));
    expect(diffTexts((s.codeAction as any).actionResult.edit.diff)).toEqual({ before: crlf, after: crlf.replace('line 2', 'line two') });
    // live 22.11 (nonl.txt): «alpha\nbeta\ngamma» → «alpha\nBETA\ngamma»
    const live = { endLine: 3, unifiedDiff: { lines: [{ text: 'alpha', type: U }, { text: 'beta', type: D }, { text: 'BETA', type: I }, { text: 'gamma', type: U }] } };
    expect(diffTexts(live)).toEqual({ before: 'alpha\nbeta\ngamma', after: 'alpha\nBETA\ngamma' });
    // a part of a file only: no texts
    expect(diffTexts({ endLine: 40, unifiedDiff: { lines: [{ text: 'x', type: U }] } })).toBeNull();
    expect(diffTexts({ startLine: 12, unifiedDiff: { lines: [{ text: 'x', type: U }] } })).toBeNull();
    expect(diffTexts({ unifiedDiff: { lines: [{ text: 'x', type: 'SOMETHING_ELSE' }] } })).toBeNull();
  });

  it('a new file, a file written over (its diff says one line end more), a failed edit, other steps', () => {
    expect(stepChange(createStep('c2', 'extra.txt', 'x'), 3)).toEqual({ change: { item: 'c2', path: path.join(dir, 'extra.txt'), kind: 'add', diff: '', move: null, whole: { before: null, after: 'x' } } });
    // live 22.11 (over.txt): «old content\nsecond\n» written over with «brand new» — the file got no line end
    const over: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'c3', name: 'write_file' } },
      codeAction: {
        actionSpec: { createFile: { path: { absoluteUri: uri('over.txt') }, overwrite: true } },
        actionResult: { edit: { diff: { endLine: 3, unifiedDiff: { lines: [{ text: 'old content', type: D }, { text: 'second', type: D }, { text: 'brand new', type: I }, { type: U }] } }, absoluteUri: uri('over.txt') } },
      },
    };
    expect(stepChange(over, 4)).toEqual({ change: { item: 'c3', path: path.join(dir, 'over.txt'), kind: 'update', diff: '', move: null, whole: { before: 'old content\nsecond\n', after: 'brand new\n', looseEnd: true } } });
    // live: an edit that failed has no result
    expect(stepChange({ type: 'CORTEX_STEP_TYPE_CODE_ACTION', status: 'CORTEX_STEP_STATUS_ERROR', codeAction: { actionSpec: { command: { isEdit: true, file: { absoluteUri: uri('big.txt') } } } } }, 2)).toBeNull();
    expect(stepChange(user('hi'), 0)).toBeNull();
    // an edit of another kind (a delete): its file is named, never touched
    const del: AgyStep = { type: 'CORTEX_STEP_TYPE_CODE_ACTION', status: 'CORTEX_STEP_STATUS_DONE', codeAction: { actionSpec: { deleteFile: { absoluteUri: uri('gone.txt') } }, actionResult: { edit: { absoluteUri: uri('gone.txt'), diff: { unifiedDiff: { lines: [{ text: 'bye', type: D }] } } } } } };
    expect(stepChange(del, 5)).toEqual({ unread: path.join(dir, 'gone.txt') });
  });

  it('the edits a rewind to before step `from` drops, oldest first', () => {
    const steps = [user('one'), editStep('e1', 'a.txt', 'a\n', 'b\n'), user('two'), editStep('e2', 'a.txt', 'b\n', 'c\n'), createStep('e3', 'n.txt', 'new\n')];
    expect(changesFrom(steps, 2).changes.map((c) => c.item)).toEqual(['e2', 'e3']);
    expect(changesFrom(steps, 0).changes.map((c) => c.item)).toEqual(['e1', 'e2', 'e3']);
  });

  it('back byte for byte: two edits of one file undone newest first, a new file removed', async () => {
    const a = path.join(dir, 'a.txt');
    const orig = 'one\r\ntwo\r\nthree\r\n';
    const mid = orig.replace('two', 'TWO');
    const last = mid.replace('three', 'THREE');
    fs.writeFileSync(a, last);
    fs.writeFileSync(path.join(dir, 'n.txt'), 'x');
    const steps = [user('go'), editStep('e1', 'a.txt', orig, mid), editStep('e2', 'a.txt', mid, last), createStep('e3', 'n.txt', 'x')];
    const plan = await planRestore(changesFrom(steps, 1).changes, readFile);
    expect(plan.kept).toEqual([]);
    await writeRestore(plan.writes);
    expect(fs.readFileSync(a)).toEqual(Buffer.from(orig));
    expect(fs.existsSync(path.join(dir, 'n.txt'))).toBe(false);
  });

  it('a file changed after agy (the person added a line) stays as it is and is named; the others go back', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'b\nmine\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'y\n');
    const steps = [user('go'), editStep('e1', 'a.txt', 'a\n', 'b\n'), editStep('e2', 'b.txt', 'x\n', 'y\n')];
    const plan = await planRestore(changesFrom(steps, 1).changes, readFile);
    expect(plan.kept).toEqual([path.join(dir, 'a.txt')]);
    expect([...plan.writes]).toEqual([[path.join(dir, 'b.txt'), 'x\n']]);
  });

  it('the person changed the file between two edits of agy: nothing of the file goes back', async () => {
    // agy: a → b; the person: b → b2; agy: b2 → c. Undoing both would drop the person's b2
    fs.writeFileSync(path.join(dir, 'a.txt'), 'c\n');
    const steps = [user('go'), editStep('e1', 'a.txt', 'a\n', 'b\n'), editStep('e2', 'a.txt', 'b2\n', 'c\n')];
    const plan = await planRestore(changesFrom(steps, 1).changes, readFile);
    expect(plan.kept).toEqual([path.join(dir, 'a.txt')]);
    expect(plan.writes.size).toBe(0);
  });

  it('a file written over goes back though the file has one line end less than its diff says; one line end more — it stays', async () => {
    const over = (id: string, name: string): AgyStep => ({
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id, name: 'write_file' } },
      codeAction: {
        actionSpec: { createFile: { path: { absoluteUri: uri(name) }, overwrite: true } },
        actionResult: { edit: { diff: { endLine: 3, unifiedDiff: { lines: [{ text: 'old content', type: D }, { text: 'second', type: D }, { text: 'brand new', type: I }, { type: U }] } }, absoluteUri: uri(name) } },
      },
    });
    fs.writeFileSync(path.join(dir, 'o1.txt'), 'brand new');
    fs.writeFileSync(path.join(dir, 'o2.txt'), 'brand new\n\n');
    const plan = await planRestore(changesFrom([over('w1', 'o1.txt'), over('w2', 'o2.txt')], 0).changes, readFile);
    expect([...plan.writes]).toEqual([[path.join(dir, 'o1.txt'), 'old content\nsecond\n']]);
    expect(plan.kept).toEqual([path.join(dir, 'o2.txt')]);
  });

  it('a new file the person removed or changed stays as it is', async () => {
    fs.writeFileSync(path.join(dir, 'n.txt'), 'x and mine');
    const plan = await planRestore(changesFrom([createStep('e1', 'n.txt', 'x'), createStep('e2', 'm.txt', 'y')], 0).changes, readFile);
    expect(plan.writes.size).toBe(0);
    expect(plan.kept.sort()).toEqual([path.join(dir, 'm.txt'), path.join(dir, 'n.txt')].sort());
  });

  it('T-326: write_file with Overwrite=true on a brand new file (edit.createFile=true) deletes it on restore, and mid-turn slice keeps earlier edit on same file', async () => {
    const newOver: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'w-new', name: 'write_file' } },
      codeAction: {
        actionSpec: { createFile: { path: { absoluteUri: uri('fresh.txt') }, overwrite: true } },
        actionResult: { edit: { createFile: true, diff: { unifiedDiff: { lines: [{ text: 'brand-new', type: I }] } }, absoluteUri: uri('fresh.txt') } },
      },
    };
    const f = path.join(dir, 'fresh.txt');
    const a = path.join(dir, 'a.txt');
    fs.writeFileSync(f, 'brand-new');
    fs.writeFileSync(a, 'v2\n');
    const steps = [user('go'), editStep('e1', 'a.txt', 'v0\n', 'v1\n'), editStep('e2', 'a.txt', 'v1\n', 'v2\n'), newOver];
    // Rewind to e1 (keepLast=1 → filesFrom=2): e1 stays ('v1\n'), e2 undone, fresh.txt removed
    const plan = await planRestore(changesFrom(steps, 2).changes, readFile);
    expect(plan.kept).toEqual([]);
    await writeRestore(plan.writes);
    expect(fs.readFileSync(a, 'utf8')).toBe('v1\n');
    expect(fs.existsSync(f)).toBe(false);
  });

  it('T-326 (В7): contradictory createFile=true with DELETE/UNCHANGED diff lines returns unread and never deletes an existing file', async () => {
    const existing = path.join(dir, 'keep.txt');
    fs.writeFileSync(existing, 'new body');
    // 1. overwrite=true on existing file (no createFile, has DELETE/UNCHANGED) -> normal update with looseEnd
    const normalOverwrite: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'w-over', name: 'write_file' } },
      codeAction: {
        actionSpec: { createFile: { path: { absoluteUri: uri('keep.txt') }, overwrite: true } },
        actionResult: { edit: { diff: { endLine: 2, unifiedDiff: { lines: [{ text: 'old body', type: D }, { text: 'new body', type: I }, { type: U }] } }, absoluteUri: uri('keep.txt') } },
      },
    };
    expect(stepChange(normalOverwrite, 1)).toMatchObject({ change: { kind: 'update', whole: { before: 'old body\n', after: 'new body\n', looseEnd: true } } });

    // 2. overwrite=true on brand-new file (createFile=true, INSERT only) -> add (deletes on restore)
    const brandNew: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'w-new', name: 'write_file' } },
      codeAction: {
        actionSpec: { createFile: { path: { absoluteUri: uri('brand.txt') }, overwrite: true } },
        actionResult: { edit: { createFile: true, diff: { unifiedDiff: { lines: [{ text: 'fresh', type: I }] } }, absoluteUri: uri('brand.txt') } },
      },
    };
    expect(stepChange(brandNew, 2)).toMatchObject({ change: { kind: 'add', whole: { before: null, after: 'fresh' } } });

    // 3. Contradiction: overwrite=true + edit.createFile=true + DELETE/UNCHANGED lines -> unread (NEVER classified as add!)
    const contradictoryDelete: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'w-bad1', name: 'write_file' } },
      codeAction: {
        actionSpec: { createFile: { path: { absoluteUri: uri('keep.txt') }, overwrite: true } },
        actionResult: { edit: { createFile: true, diff: { endLine: 2, unifiedDiff: { lines: [{ text: 'old body', type: D }, { text: 'new body', type: I }, { type: U }] } }, absoluteUri: uri('keep.txt') } },
      },
    };
    expect(stepChange(contradictoryDelete, 3)).toEqual({ unread: existing });

    const contradictoryUnchanged: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'w-bad2', name: 'write_file' } },
      codeAction: {
        actionSpec: { createFile: { path: { absoluteUri: uri('keep.txt') } } },
        actionResult: { edit: { createFile: true, diff: { unifiedDiff: { lines: [{ text: 'same', type: U }, { text: 'added', type: I }] } }, absoluteUri: uri('keep.txt') } },
      },
    };
    expect(stepChange(contradictoryUnchanged, 4)).toEqual({ unread: existing });

    const { changes, unread } = changesFrom([contradictoryDelete], 0);
    expect(changes).toEqual([]);
    expect(unread).toEqual([existing]);
    expect(fs.readFileSync(existing, 'utf8')).toBe('new body');
  });

  it('T-326 (К5): any unreadable later edit excludes all earlier changes for the same file (never deletes or overwrites it)', async () => {
    const xPath = path.join(dir, 'x.txt');
    const otherPath = path.join(dir, 'other.txt');
    fs.writeFileSync(xPath, 'created-then-unreadable');
    fs.writeFileSync(otherPath, 'v2\n');

    // 1. Created file followed by 3 kinds of unreadable edits on the same path -> x.txt excluded from changes, other.txt still included
    const missingDiff: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'u1', name: 'edit_file' } },
      codeAction: {
        actionSpec: { command: { isEdit: true, file: { absoluteUri: uri('x.txt') } } },
        actionResult: { edit: { absoluteUri: uri('x.txt') } },
      },
    };
    const partialStartLine: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'u2', name: 'edit_file' } },
      codeAction: {
        actionSpec: { command: { isEdit: true, file: { absoluteUri: uri('x.txt') } } },
        actionResult: { edit: { absoluteUri: uri('x.txt'), diff: { startLine: 2, unifiedDiff: { lines: [{ text: 'a', type: D }, { text: 'b', type: I }] } } } },
      },
    };
    const contradictoryCreate: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'u3', name: 'write_file' } },
      codeAction: {
        actionSpec: { createFile: { path: { absoluteUri: uri('x.txt') }, overwrite: true } },
        actionResult: { edit: { createFile: true, absoluteUri: uri('x.txt'), diff: { endLine: 1, unifiedDiff: { lines: [{ text: 'old', type: D }, { text: 'new', type: I }] } } } },
      },
    };

    for (const unreadable of [missingDiff, partialStartLine, contradictoryCreate]) {
      const steps = [user('go'), createStep('c1', 'x.txt', 'created-then-unreadable'), editStep('o1', 'other.txt', 'v1\n', 'v2\n'), unreadable];
      const { changes, unread } = changesFrom(steps, 1);
      expect(changes.map((c) => c.path)).toEqual([otherPath]);
      expect(unread).toEqual([xPath]);
      const plan = await planRestore(changes, readFile);
      expect(plan.writes.has(xPath)).toBe(false);
      expect(plan.writes.get(otherPath)).toBe('v1\n');
    }

    // 2. Existing file edited in step 1 + unreadable edit in step 2 (also mixed-case on Windows) -> excluded and unread deduplicated
    const altCaseName = process.platform === 'win32' ? 'X.TXT' : 'x.txt';
    const altUnreadable: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'u4', name: 'edit_file' } },
      codeAction: {
        actionSpec: { command: { isEdit: true, file: { absoluteUri: uri(altCaseName) } } },
        actionResult: { edit: { absoluteUri: uri(altCaseName), diff: { startLine: 5, unifiedDiff: { lines: [{ text: 'x', type: I }] } } } },
      },
    };
    const res = changesFrom([user('go'), editStep('e1', 'x.txt', 'orig\n', 'mid\n'), altUnreadable, missingDiff], 1);
    expect(res.changes).toEqual([]);
    expect(res.unread).toHaveLength(1);
    expect(fs.readFileSync(xPath, 'utf8')).toBe('created-then-unreadable');
  });
});
