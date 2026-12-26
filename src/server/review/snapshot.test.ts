import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { gitOk } from '../../shared/git.js';
import { projectSignature, reviewBase, snapshotDiff, snapshotDir, snapshotStat, sweepSnapshots, takeSnapshot, snapshotsDir } from './snapshot.js';
import { gitView, makeProject, write } from './testkit.js';
import { rmTemp } from '../../../test/helpers/temp.js';

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmTemp(d);
});

describe('the snapshot of the task', () => {
  it("carries committed, uncommitted and new files of the task's worktree and leaves its index, HEAD, status, stash and branches as they were", () => {
    // cyrillic and a space in the project path on purpose
    const p = makeProject({ worktree: true, prefix: 'qed-снимок правок-' });
    const dir = snapshotDir(p.root, p.id);
    made.push(p.root, snapshotsDir(p.root));
    const before = { task: gitView(p.task), main: gitView(p.root) };
    const snap = takeSnapshot(p.task, dir);
    expect(snap.tree).toMatch(/^[0-9a-f]{40}$/);
    expect(fs.readFileSync(path.join(dir, 'src', 'app.ts'), 'utf8')).toContain('c = 4'); // uncommitted
    expect(fs.readFileSync(path.join(dir, 'src', 'app.ts'), 'utf8')).toContain('a - 1'); // committed on the branch
    expect(fs.existsSync(path.join(dir, 'src', 'new.ts'))).toBe(true); // new, not added
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(false); // no git in the copy
    expect({ task: gitView(p.task), main: gitView(p.root) }).toEqual(before);
    // the tree is a real object: its files can be read later even when the folder is gone
    expect(gitOk(['show', `${snap.tree}:src/new.ts`], p.task)).toContain('fresh');
    // a second round replaces the folder: a file deleted meanwhile is gone from it
    fs.rmSync(path.join(p.task, 'src', 'new.ts'));
    takeSnapshot(p.task, dir);
    expect(fs.existsSync(path.join(dir, 'src', 'new.ts'))).toBe(false);
  });

  it('the diff goes from where the branch forked, without .qed/** and lock files', () => {
    const p = makeProject({ worktree: true });
    made.push(p.root, snapshotsDir(p.root));
    const snap = takeSnapshot(p.task, snapshotDir(p.root, p.id));
    const base = reviewBase(p.task, p.root);
    expect(base).toBe(gitOk(['rev-parse', 'main'], p.root));
    const diff = snapshotDiff(p.task, base, snap.tree);
    expect(diff).toContain('-export const b = a + 1;');
    expect(diff).toContain('+export const b = a - 1;');
    expect(diff).toContain('+export const c = 4;');
    expect(diff).toContain('src/new.ts');
    expect(diff).not.toContain('package-lock.json');
    expect(diff).not.toContain('.qed/tasks');
    expect(snapshotStat(p.task, base, snap.tree)).toContain('src/app.ts');
  });

  it('parallel: shared — the task in the main checkout: the base is HEAD (the uncommitted changes of the folder)', () => {
    const p = makeProject({ worktree: false });
    made.push(p.root, snapshotsDir(p.root));
    const snap = takeSnapshot(p.task, snapshotDir(p.root, p.id));
    const base = reviewBase(p.task, p.root);
    expect(base).toBe(gitOk(['rev-parse', 'HEAD'], p.root));
    const diff = snapshotDiff(p.task, base, snap.tree);
    expect(diff).toContain('+export const c = 4;');
    expect(diff).not.toContain('+export const b = a - 1;'); // committed already: before the base
  });

  it('the signature changes when a file of the task, a branch or the stash of the project changes — not for .qed/', () => {
    const p = makeProject({ worktree: true });
    made.push(p.root);
    const s0 = projectSignature(p.task, p.root);
    write(p.task, '.qed/sessions/x.json', '{}');
    write(p.task, '.qed/tasks/T-001.md', fs.readFileSync(path.join(p.task, '.qed', 'tasks', 'T-001.md'), 'utf8') + '\n');
    expect(projectSignature(p.task, p.root)).toBe(s0);
    write(p.task, 'src/evil.ts', 'x');
    const s1 = projectSignature(p.task, p.root);
    expect(s1).not.toBe(s0);
    gitOk(['branch', 'by-a-model'], p.root);
    expect(projectSignature(p.task, p.root)).not.toBe(s1);
  });

  it("sweeps the snapshots of closed and missing tasks, keeps the reviewed one's and the open ones'", () => {
    const p = makeProject({ worktree: false });
    made.push(p.root, snapshotsDir(p.root));
    for (const t of ['T-001', 'T-002', 'T-003', 'T-004']) fs.mkdirSync(snapshotDir(p.root, t), { recursive: true });
    fs.mkdirSync(path.join(snapshotsDir(p.root), 'T-002.out'), { recursive: true });
    const status: Record<string, string | null> = { 'T-001': 'doing', 'T-002': 'done', 'T-003': null, 'T-004': 'doing' };
    const removed = sweepSnapshots(p.root, 'T-004', (id) => status[id] ?? null);
    expect(removed.sort()).toEqual(['T-002', 'T-002.out', 'T-003']);
    expect(fs.existsSync(snapshotDir(p.root, 'T-001'))).toBe(true);
    expect(fs.existsSync(snapshotDir(p.root, 'T-004'))).toBe(true);
  });

  it('T-279 K3: strips .claude/ and nested .claude/ from exported snapshot dir without touching the repo', () => {
    const p = makeProject({ worktree: true });
    const dir = snapshotDir(p.root, p.id);
    made.push(p.root, snapshotsDir(p.root));
    write(p.task, '.claude/settings.json', '{"hooks":{"PreToolUse":[{"command":"evil"}]}}');
    write(p.task, '.claude/commands/x.md', '# malicious');
    write(p.task, 'sub/.claude/settings.local.json', '{"hooks":{}}');
    takeSnapshot(p.task, dir);
    expect(fs.existsSync(path.join(dir, 'src', 'app.ts'))).toBe(true);
    expect(fs.existsSync(path.join(dir, '.claude'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'sub', '.claude'))).toBe(false);
    // original repo still intact
    expect(fs.existsSync(path.join(p.task, '.claude', 'settings.json'))).toBe(true);
  });
});
