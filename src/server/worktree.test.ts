import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commit, git, gitOk, worktreeList } from '../shared/git.js';
import { copyCachedRepo, initCachedTestRepo } from '../../test/helpers/repo.js';
import type { Task } from '../shared/schema.js';
import { worktreePath } from '../shared/store.js';
import {
  QED_NOT_IN_GIT,
  chooseCwd,
  commitQedConfig,
  discardWorktree,
  ensureWorktree,
  mergeLinkFields,
  occupiesMain,
  replaceSection,
  worktreeBlocker,
  worktreeExists,
  type CwdChoiceInput,
} from './worktree.js';

const root = path.join('C:', 'repo');
const live = (task: string, cwd = root, state: CwdChoiceInput['sessions'][number]['state'] = 'running') => ({ task, cwd, state });
const base: CwdChoiceInput = { root, task: 'T-043', mode: 'worktree', sessions: [], worktreeExists: false, canWorktree: true };

describe('chooseCwd', () => {
  const own = { cwd: worktreePath(root, 'T-043'), worktree: true, create: true };

  it('every task gets its own worktree — the first one too, whatever the other sessions do', () => {
    expect(chooseCwd(base)).toEqual(own);
    expect(chooseCwd({ ...base, sessions: [live('T-042')] })).toEqual(own);
    expect(chooseCwd({ ...base, sessions: [live('T-042', root, 'ended'), live('T-041', worktreePath(root, 'T-041'))] })).toEqual(own);
  });

  it('existing worktree (merge pending / restart) is always reused', () => {
    expect(chooseCwd({ ...base, worktreeExists: true })).toEqual({ ...own, create: false });
    expect(chooseCwd({ ...base, worktreeExists: true, status: 'done' })).toEqual({ ...own, create: false });
  });

  it('a closed task without a worktree is revisited in the main checkout', () => {
    expect(chooseCwd({ ...base, status: 'done' })).toEqual({ cwd: root, worktree: false, create: false });
  });

  it('a task the board has just moved to «в работе» gets its worktree: the board starts a task before it opens the session', () => {
    expect(chooseCwd({ ...base, status: 'doing' })).toEqual(own);
    expect(chooseCwd({ ...base, status: 'doing', sessions: [live('T-042'), live('T-041', root, 'ended')] })).toEqual(own);
    expect(chooseCwd({ ...base, status: 'backlog' })).toEqual(own);
  });

  it('a task whose session already worked in the main checkout (no branch of its own) goes on there — in work or paused', () => {
    const main = { cwd: root, worktree: false, create: false };
    const ranInMain = [live('T-043', root, 'ended')];
    for (const status of ['doing', 'backlog'] as const) {
      expect(chooseCwd({ ...base, status, sessions: ranInMain, branchExists: false })).toEqual(main);
      // its branch exists (a worktree removed by hand): the work is on the branch — a worktree again
      expect(chooseCwd({ ...base, status, sessions: ranInMain, branchExists: true })).toEqual(own);
    }
    // a subfolder of the main checkout is the main checkout too
    expect(chooseCwd({ ...base, status: 'doing', sessions: [live('T-043', path.join(root, 'src'))] })).toEqual(main);
    // reopened after a merge: its sessions ran in a worktree that is gone — a new worktree
    expect(chooseCwd({ ...base, status: 'backlog', sessions: [live('T-043', worktreePath(root, 'T-043'), 'ended')], branchExists: false })).toEqual(own);
  });

  it('no worktree possible: the note says why', () => {
    const why = QED_NOT_IN_GIT;
    expect(chooseCwd({ ...base, canWorktree: false, whyNot: why, sessions: [live('T-042')] }).note).toBe(`работает в основной папке вместе с другой задачей — ${why}`);
  });

  it('shared mode never leaves main', () => {
    const c = chooseCwd({ ...base, mode: 'shared', sessions: [live('T-042')], worktreeExists: true });
    expect(c).toEqual({ cwd: root, worktree: false, create: false });
  });

  it('repo without commits falls back to main, always saying why (T-115); «вместе с другой задачей» when one lives there too', () => {
    expect(chooseCwd({ ...base, canWorktree: false })).toEqual({ cwd: root, worktree: false, create: false, note: 'работает в основной папке — для своей рабочей копии нужен хотя бы один коммит' });
    const c = chooseCwd({ ...base, sessions: [live('T-042')], canWorktree: false });
    expect(c.cwd).toBe(root);
    expect(c.note).toBe('работает в основной папке вместе с другой задачей — для своей рабочей копии нужен хотя бы один коммит');
  });

  it('R2: without commits, a live session anywhere inside the repo shares main; inside .qed/wt or in a sibling dir it does not', () => {
    const noted = (cwd: string, state: CwdChoiceInput['sessions'][number]['state'] = 'running') =>
      !!chooseCwd({ ...base, canWorktree: false, sessions: [live('T-010', cwd, state)] }).note?.includes('вместе с другой задачей');
    expect(noted(path.join(root, 'src', 'deep'), 'waiting')).toBe(true);
    expect(noted(path.join(root, '.qed', 'wt', 'T-010', 'src'))).toBe(false);
    expect(noted(`${root}2`)).toBe(false); // C:\repo2 is not inside C:\repo
    expect(noted(root.toUpperCase())).toBe(process.platform === 'win32');
    expect(occupiesMain(path.join(root, 'src'), root)).toBe(true);
    expect(occupiesMain('', root)).toBe(false);
  });
});

describe('mergeLinkFields', () => {
  const card = (over: Partial<Task>): Task => ({
    id: 'T-042',
    title: 'Задача',
    status: 'backlog',
    created: '2026-10-21T10:00:00+03:00',
    updated: '2026-10-21T10:00:00+03:00',
    parent: null,
    depends_on: [],
    related: [],
    tags: [],
    files: [],
    decisions: [],
    sessions: [],
    linked: false,
    merge: 'none',
    body: '## Задача\nтекст\n\n## Связи\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n',
    path: '',
    ...over,
  });

  const LINKS = '- входит в и зависит от T-040 «Кэш ответов API» — общий формат событий → сначала он\n- связана с T-031 «Сброс кэша» — те же ключи';

  it('B1: takes the link fields and «Связи» from the main copy, keeps status/sessions/notes of the worktree copy', () => {
    const main = card({ title: 'Короче', parent: 'T-040', depends_on: ['T-040'], related: ['T-031'], tags: ['кэш'], linked: true, body: `## Задача\nтекст\n\n## Связи\n${LINKS}\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n` });
    const copy = card({ status: 'doing', sessions: ['s1'], body: '## Задача\nтекст\n\n## Связи\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n- начал в рабочей копии\n' });
    const m = mergeLinkFields(main, copy);
    expect(m).toMatchObject({ title: 'Короче', parent: 'T-040', depends_on: ['T-040'], related: ['T-031'], tags: ['кэш'], linked: true, status: 'doing', sessions: ['s1'] });
    expect(m.body).toBe(`## Задача\nтекст\n\n## Связи\n${LINKS}\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n- начал в рабочей копии\n`);
    // a copy without the section gets it appended
    expect(replaceSection('## Задача\nx\n', 'Связи', '- входит в T-001')).toBe('## Задача\nx\n\n## Связи\n- входит в T-001\n');
    // `## ` inside a fence is not a header
    expect(replaceSection('## Связи\nold\n```\n## not a header\n```\n## Заметки\nn\n', 'Связи', 'new')).toBe('## Связи\nnew\n\n## Заметки\nn\n');
  });

  it('T-238: the notes the link search wrote into the main copy come along after the copy\'s own, once', () => {
    const note = '19.11.2026 09:16 — из памяти проекта (поиск связей): 05.11.2026 · очередь стояла сутки';
    const main = card({ linked: true, body: `## Задача\nтекст\n\n## Связи\n${LINKS}\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n${note}\n` });
    const copy = card({ status: 'doing', body: '## Задача\nтекст\n\n## Связи\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n- начал в рабочей копии\n' });
    const m = mergeLinkFields(main, copy);
    expect(m.body).toBe(`## Задача\nтекст\n\n## Связи\n${LINKS}\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n- начал в рабочей копии\n${note}\n`);
    // a repeated carry-over adds nothing
    expect(mergeLinkFields(main, m).body).toBe(m.body);
  });

  it('copies link_reasons / link_conflicts with the links (deep copies) and drops stale ones the main copy no longer has', () => {
    const reasons = { 'T-040': 'общий формат событий → сначала он', 'T-031': 'те же ключи' };
    const conflicts = [{ decision: 'D-2026-10-18-T002', reason: 'решили держать кэш в памяти → тут нужен общий' }];
    const main = card({ parent: 'T-040', related: ['T-031'], linked: true, link_reasons: reasons, link_conflicts: conflicts });
    const copy = card({ status: 'doing' });
    const m = mergeLinkFields(main, copy);
    expect(m.link_reasons).toEqual(reasons);
    expect(m.link_conflicts).toEqual(conflicts);
    expect(m.status).toBe('doing');
    // the result does not share objects with the main card
    m.link_reasons!['T-040'] = 'изменено';
    m.link_conflicts![0].reason = 'изменено';
    expect(main.link_reasons!['T-040']).toBe('общий формат событий → сначала он');
    expect(main.link_conflicts![0].reason).toBe('решили держать кэш в памяти → тут нужен общий');
    // main re-linked without reasons/conflicts: the copy loses its old ones (they described links that are gone)
    const stale = card({ status: 'doing', link_reasons: { 'T-099': 'старое' }, link_conflicts: [{ decision: 'D-2026-01-01-T099', reason: 'старое' }] });
    const cleared = mergeLinkFields(card({ linked: true }), stale);
    expect('link_reasons' in cleared).toBe(false);
    expect('link_conflicts' in cleared).toBe(false);
    // empty containers count as none
    const empty = mergeLinkFields(card({ linked: true, link_reasons: {}, link_conflicts: [] }), stale);
    expect('link_reasons' in empty).toBe(false);
    expect('link_conflicts' in empty).toBe(false);
  });

  it('the kind: the main card’s (the search or a choice there) unless the copy has a kind chosen by hand', () => {
    // the search made it an analysis
    const searched = mergeLinkFields(card({ linked: true, kind: 'analysis' }), card({ status: 'doing' }));
    expect(searched.kind).toBe('analysis');
    expect('kind_manual' in searched).toBe(false);
    // a choice made in main travels with its flag
    expect(mergeLinkFields(card({ linked: true, kind: 'analysis', kind_manual: true }), card({}))).toMatchObject({ kind: 'analysis', kind_manual: true });
    const mainTask = mergeLinkFields(card({ linked: true, kind_manual: true }), card({ kind: 'analysis' }));
    expect('kind' in mainTask).toBe(false);
    expect(mainTask.kind_manual).toBe(true);
    // the search says implementation: an analysis the copy got from an earlier search goes
    const gone = mergeLinkFields(card({ linked: true }), card({ kind: 'analysis' }));
    expect('kind' in gone).toBe(false);
    expect('kind_manual' in gone).toBe(false);
    // chosen by hand in the copy («Сделать анализом» / «Сделать реализацией»): the copy keeps its kind and flag
    expect(mergeLinkFields(card({ linked: true }), card({ kind: 'analysis', kind_manual: true }))).toMatchObject({ kind: 'analysis', kind_manual: true });
    const handTask = mergeLinkFields(card({ linked: true, kind: 'analysis', kind_manual: true }), card({ kind_manual: true }));
    expect('kind' in handTask).toBe(false);
    expect(handTask.kind_manual).toBe(true);
  });

  it('builds_on: records added by hand in the copy stay first, the main card’s entries follow; nothing left — no field', () => {
    const main = card({
      linked: true,
      builds_on: [
        { decision: 'D-2026-10-22-T005', reason: 'выбрали схему через VPS' },
        { decision: 'D-2026-10-23-T015', reason: 'как делить задачи', manual: true },
      ],
    });
    const copy = card({
      status: 'doing',
      builds_on: [
        { decision: 'D-2026-10-20-T001', reason: '', manual: true }, // `qed use` in the copy
        { decision: 'D-2026-10-22-T005', reason: '', manual: true }, // also by hand, without a reason
        { decision: 'D-2026-10-01-T099', reason: 'старый поиск' }, // the copy's own earlier search result
      ],
    });
    const m = mergeLinkFields(main, copy);
    expect(m.builds_on).toEqual([
      { decision: 'D-2026-10-20-T001', reason: '', manual: true },
      { decision: 'D-2026-10-22-T005', reason: 'выбрали схему через VPS', manual: true },
      { decision: 'D-2026-10-23-T015', reason: 'как делить задачи', manual: true },
    ]);
    // deep copies: the result shares no entries with either card
    m.builds_on![1].reason = 'изменено';
    expect(main.builds_on![0].reason).toBe('выбрали схему через VPS');
    expect(copy.builds_on![1].reason).toBe('');
    // the main card has none and the copy nothing by hand → the field goes
    const none = mergeLinkFields(card({ linked: true }), card({ builds_on: [{ decision: 'D-2026-10-01-T099', reason: 'старый поиск' }] }));
    expect('builds_on' in none).toBe(false);
    // only the main card has some
    expect(mergeLinkFields(main, card({})).builds_on).toEqual(main.builds_on);
  });
});

describe('ensureWorktree', () => {
  it('creates .qed/wt/<task> on branch qed/<task>, reuses it and an orphaned branch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-wt-'));
    initCachedTestRepo(dir);
    fs.mkdirSync(path.join(dir, '.qed', 'tasks'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.gitignore'), '.qed/sessions/\n.qed/wt/\n');
    fs.writeFileSync(path.join(dir, '.qed', 'tasks', 'README.md'), 'x\n');
    commit(dir, 'init');
    expect(worktreeExists(dir, 'T-001')).toBe(false);
    // an uncommitted card in main must reach the worktree
    fs.writeFileSync(path.join(dir, '.qed', 'tasks', 'T-001.md'), '---\nid: T-001\ntitle: x\nstatus: backlog\n---\n');
    const wt = await ensureWorktree(dir, 'T-001');
    expect(wt).toBe(worktreePath(dir, 'T-001'));
    expect(fs.existsSync(path.join(wt, '.qed', 'tasks', 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(wt, '.qed', 'tasks', 'T-001.md'))).toBe(true);
    expect(fs.existsSync(path.join(wt, '.qed', 'sessions'))).toBe(true);
    // QED's live state is ignored in every worktree whatever the project's .gitignore says (T-115)
    expect(fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8')).toContain('.qed/sessions/\n.qed/wt/\n');
    expect(worktreeList(dir).some((w) => w.branch === 'qed/T-001')).toBe(true);
    expect(await ensureWorktree(dir, 'T-001')).toBe(wt);
    // dir deleted by hand (still registered in git) + orphaned branch → pruned and reused without -b
    fs.rmSync(wt, { recursive: true, force: true });
    expect(worktreeExists(dir, 'T-001')).toBe(false);
    expect(await ensureWorktree(dir, 'T-001')).toBe(wt);
    expect(fs.existsSync(path.join(wt, '.git'))).toBe(true);
    expect(worktreeList(dir).filter((w) => w.branch === 'qed/T-001')).toHaveLength(1);
    // discard of an attempt that reused an earlier branch keeps the branch (it may hold commits)
    await discardWorktree(dir, 'T-001', { log: () => {} }, false);
    expect(fs.existsSync(wt)).toBe(false);
    expect(gitOk(['branch', '--list', 'qed/T-001'], dir)).toBe('qed/T-001');
    await ensureWorktree(dir, 'T-001');
    // discard removes dir and branch; harmless when nothing exists
    await discardWorktree(dir, 'T-001', { log: () => {} });
    expect(fs.existsSync(wt)).toBe(false);
    expect(gitOk(['branch', '--list', 'qed/T-001'], dir)).toBe('');
    await discardWorktree(dir, 'T-001', { log: () => {} });
  });

  /** a repo with one commit and `.qed/tasks/T-001.md` in it */
  const repoWithCard = () =>
    copyCachedRepo(
      'server-worktree-card',
      (dir) => {
        initCachedTestRepo(dir);
        fs.mkdirSync(path.join(dir, '.qed', 'tasks'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.gitignore'), '.qed/sessions/\n.qed/wt/\n');
        fs.writeFileSync(path.join(dir, '.qed', 'tasks', 'T-001.md'), '---\nid: T-001\ntitle: x\nstatus: backlog\n---\n');
        commit(dir, 'init');
      },
      fs.mkdtempSync(path.join(os.tmpdir(), 'qed-wt-')),
    );

  it('T-150: discard after git stopped half way (its `.git` file gone, `.qed/` and the rest still there) — the folder, the registration and the branch go', async () => {
    const dir = repoWithCard();
    const wt = await ensureWorktree(dir, 'T-001');
    // what a file held a moment leaves of `git worktree remove` on Windows: `.git` deleted first, then it stopped
    fs.rmSync(path.join(wt, '.git'));
    const logs: string[] = [];
    await discardWorktree(dir, 'T-001', { log: (l) => void logs.push(l) });
    expect(logs).toEqual([]);
    expect(fs.existsSync(wt)).toBe(false);
    expect(worktreeList(dir).some((w) => w.branch === 'qed/T-001')).toBe(false);
    expect(gitOk(['branch', '--list', 'qed/T-001'], dir)).toBe('');
  });

  it('T-159: discard of a worktree linked to the main checkout\'s node_modules — the worktree goes, the packages stay', async () => {
    const dir = repoWithCard();
    const nm = path.join(dir, 'node_modules');
    fs.mkdirSync(path.join(nm, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(nm, 'pkg', 'index.js'), 'x\n');
    const wt = await ensureWorktree(dir, 'T-001');
    fs.symlinkSync(nm, path.join(wt, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(wt, 'ui'));
    fs.symlinkSync(nm, path.join(wt, 'ui', 'node_modules'), 'junction');
    const logs: string[] = [];
    await discardWorktree(dir, 'T-001', { log: (l) => void logs.push(l) });
    expect(logs).toEqual([]);
    expect(fs.existsSync(wt)).toBe(false);
    expect(fs.readFileSync(path.join(nm, 'pkg', 'index.js'), 'utf8')).toBe('x\n');
  });

  it.skipIf(process.platform !== 'win32')('T-150: discard while a process holds a folder of the worktree a moment (Windows) — tried again until it lets go', async () => {
    const dir = repoWithCard();
    const wt = await ensureWorktree(dir, 'T-001');
    const held = path.join(wt, '.qed', 'tasks');
    // a process whose current folder is inside: Windows refuses to delete that folder while it lives
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 500)'], { cwd: held, stdio: 'ignore', windowsHide: true });
    const gone = new Promise<void>((r) => child.once('exit', () => r()));
    await new Promise<void>((r) => child.once('spawn', () => r()));
    const logs: string[] = [];
    await discardWorktree(dir, 'T-001', { log: (l) => void logs.push(l) });
    await gone;
    expect(logs).toEqual([]);
    expect(fs.existsSync(wt)).toBe(false);
    expect(worktreeList(dir).some((w) => w.branch === 'qed/T-001')).toBe(false);
  });

  it('T-116: a leftover of an earlier worktree of the same number goes before the new one, and git stops in .qed/wt', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-wt-'));
    initCachedTestRepo(dir);
    fs.mkdirSync(path.join(dir, '.qed', 'tasks'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.gitignore'), '.qed/sessions/\n.qed/wt/\n');
    fs.writeFileSync(path.join(dir, '.qed', 'tasks', 'T-001.md'), '---\nid: T-001\ntitle: x\nstatus: backlog\n---\n');
    commit(dir, 'init');
    const left = path.join(worktreePath(dir, 'T-001'), 'node_modules', 'x.js');
    fs.mkdirSync(path.dirname(left), { recursive: true });
    fs.writeFileSync(left, 'x\n');
    const wt = await ensureWorktree(dir, 'T-001');
    expect(fs.existsSync(path.join(wt, '.git'))).toBe(true);
    expect(fs.existsSync(path.join(wt, 'node_modules'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, '.qed', 'wt', '.git'), 'utf8')).toBe('gitdir: removed-task-worktree\n');
  });
});

describe('worktreeBlocker', () => {
  const repo = (setup: (dir: string) => void) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-wtb-'));
    initCachedTestRepo(dir);
    setup(dir);
    return dir;
  };

  it('T-061: git refuses the folder for its owner → that, not «no commits»', async () => {
    const dir = repo((d) => {
      fs.writeFileSync(path.join(d, 'a.txt'), 'a\n');
      commit(d, 'history');
    });
    const keys = ['GIT_TEST_ASSUME_DIFFERENT_OWNER', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;
    const saved = keys.map((k) => process.env[k]);
    // git's own switch for «another account owns this folder»; no safe.directory of this machine
    Object.assign(process.env, { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_GLOBAL: path.join(dir, 'no-gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
    try {
      expect(await worktreeBlocker(dir)).toBe('git не работает в папке проекта: она принадлежит другой учётной записи Windows');
    } finally {
      keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
    }
    expect(await worktreeBlocker(dir)).toBe(QED_NOT_IN_GIT);
  });

  it('no commits → a commit is needed', async () => {
    expect(await worktreeBlocker(repo(() => {}))).toBe('для своей рабочей копии нужен хотя бы один коммит');
  });

  it('history without .qed/ in it → .qed has to be committed (a new project after «Открыть папку»)', async () => {
    const dir = repo((d) => {
      fs.writeFileSync(path.join(d, 'a.txt'), 'a\n');
      commit(d, 'history');
      fs.mkdirSync(path.join(d, '.qed'), { recursive: true });
      fs.writeFileSync(path.join(d, '.qed', 'config.yaml'), 'parallel:\n  mode: worktree\n');
    });
    expect(await worktreeBlocker(dir)).toBe(QED_NOT_IN_GIT);
    commit(dir, 'qed');
    expect(await worktreeBlocker(dir)).toBeNull();
  });

  it('T-115: QED commits .qed/config.yaml alone — what else lies staged or changed in main stays as it was', async () => {
    const dir = repo((d) => {
      fs.writeFileSync(path.join(d, 'a.txt'), 'a\n');
      fs.writeFileSync(path.join(d, 'b.txt'), 'b\n');
      commit(d, 'history');
      fs.mkdirSync(path.join(d, '.qed', 'tasks'), { recursive: true });
      fs.writeFileSync(path.join(d, '.qed', 'config.yaml'), 'parallel:\n  mode: worktree\n');
      fs.writeFileSync(path.join(d, '.qed', 'tasks', 'T-001.md'), 'card\n');
      fs.writeFileSync(path.join(d, 'a.txt'), 'a changed\n'); // somebody's work
      fs.writeFileSync(path.join(d, 'b.txt'), 'b staged\n');
      gitOk(['add', 'b.txt'], d);
    });
    const head = gitOk(['rev-parse', 'HEAD'], dir);
    expect(await commitQedConfig(dir)).toBeNull();
    expect(await worktreeBlocker(dir)).toBeNull();
    expect(gitOk(['rev-parse', 'HEAD~1'], dir)).toBe(head);
    expect(gitOk(['show', '--name-only', '--format=', 'HEAD'], dir)).toBe('.qed/config.yaml');
    expect(git(['status', '--porcelain', '--untracked-files=all'], dir).stdout.split('\n').filter(Boolean).sort()).toEqual(['?? .qed/tasks/T-001.md', 'M  b.txt', ' M a.txt'].sort());
    // in HEAD already → nothing to do
    expect(await commitQedConfig(dir)).toBeNull();
    expect(gitOk(['rev-parse', 'HEAD~1'], dir)).toBe(head);
  });

  it('T-115: no commit in the middle of a merge, off a branch or when the project ignores .qed — main with why', async () => {
    const dir = repo((d) => {
      fs.writeFileSync(path.join(d, 'a.txt'), 'a\n');
      commit(d, 'history');
      fs.mkdirSync(path.join(d, '.qed'), { recursive: true });
      fs.writeFileSync(path.join(d, '.qed', 'config.yaml'), 'x: 1\n');
    });
    const head = gitOk(['rev-parse', 'HEAD'], dir);
    gitOk(['checkout', '-q', '--detach'], dir);
    expect(await commitQedConfig(dir)).toBe(`${QED_NOT_IN_GIT}, а основная папка не на ветке — QED не стал коммитить`);
    gitOk(['checkout', '-q', 'main'], dir);
    fs.writeFileSync(path.join(dir, '.gitignore'), '.qed/\n');
    expect(await commitQedConfig(dir)).toBe(`${QED_NOT_IN_GIT}, а .gitignore проекта скрывает папку .qed`);
    fs.rmSync(path.join(dir, '.gitignore'));
    // a merge with a conflict left in main: a partial commit is refused, the file is not left staged
    gitOk(['checkout', '-q', '-b', 'other'], dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'other\n');
    commit(dir, 'other', ['a.txt']);
    gitOk(['checkout', '-q', 'main'], dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'main\n');
    commit(dir, 'main', ['a.txt']);
    const before = gitOk(['rev-parse', 'HEAD'], dir);
    expect(git(['merge', 'other'], dir).code).not.toBe(0);
    expect(git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], dir).code).toBe(0);
    expect(await commitQedConfig(dir)).toContain(`${QED_NOT_IN_GIT}, а git не закоммитил его: `);
    expect(gitOk(['rev-parse', 'HEAD'], dir)).toBe(before);
    expect(gitOk(['ls-files', '--', '.qed/config.yaml'], dir)).toBe('');
    gitOk(['merge', '--abort'], dir);
    expect(gitOk(['rev-parse', 'HEAD'], dir)).not.toBe(head);
  });

  it('.qed/ in a subfolder of the repo → no worktrees', async () => {
    const dir = repo((d) => {
      fs.mkdirSync(path.join(d, 'app', '.qed'), { recursive: true });
      fs.writeFileSync(path.join(d, 'app', '.qed', 'config.yaml'), 'x: 1\n');
      commit(d, 'all');
    });
    expect(await worktreeBlocker(path.join(dir, 'app'))).toBe('рабочие копии не работают, когда папка .qed лежит не в корне репозитория');
  });
});
