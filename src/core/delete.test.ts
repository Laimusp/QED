import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../cli.js';
import { answerPath } from '../shared/answer.js';
import { addTold, planPath, toldPath, writePlan } from '../shared/coord.js';
import { commit, git, worktreeAdd, worktreeList } from '../shared/git.js';
import type { Task } from '../shared/schema.js';
import { nextTaskId, readTask, releaseDir, reviewDir, sessionPath, setTaskStatus, taskExists, taskImagesDir, taskPath, writeReview, writeSession, writeTask } from '../shared/store.js';
import { bodyWithoutLink, deleteTask, withoutLinksTo } from './delete.js';
import { addTask, isolateHome, makeRepo, runCli, writeFile } from './testkit.js';

const SID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const SID2 = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

const refusal = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ValidationFailure) return e.lines;
    throw e;
  }
  throw new Error('expected ValidationFailure');
};

const LINKS = (lines: string[]) => `## Задача\nтекст\n\n## Связи\n${lines.join('\n')}\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n`;

/** Card `id` linked to `to` the way `qed link` writes it: the fields, the reason, the line of «Связи». */
function linkTo(root: string, id: string, to: string, extra: Partial<Task> = {}): Task {
  const t = readTask(root, id);
  return writeTask(root, {
    ...t,
    related: [to],
    link_reasons: { [to]: 'та же карточка' },
    body: LINKS([`- связана с ${to} «Удаляемая» — та же карточка`]),
    ...extra,
  });
}

function session(root: string, sid: string, task: string, state: 'ended' | 'running', pid?: number): void {
  const now = new Date().toISOString();
  writeSession(root, { session_id: sid, task, state, started: now, updated: now, ...(pid ? { pid } : {}) } as never);
}

describe('withoutLinksTo / bodyWithoutLink', () => {
  it('drops the id from the fields, its reason and its line of «Связи»; the others and the hand-written lines stay', () => {
    const body = LINKS(['- зависит от и связана с T-111 «Удаляемая» — та же карточка', '- связана с T-1110 «Другая» — не та', '- своя строка про T-111']);
    const t = { id: 'T-005', title: 'x', parent: 'T-111', depends_on: ['T-111', 'T-002'], related: ['T-111', 'T-1110'], link_reasons: { 'T-111': 'та же карточка', 'T-1110': 'не та' }, body } as unknown as Task;
    const c = withoutLinksTo(t, 'T-111')!;
    expect(c).toMatchObject({ parent: null, depends_on: ['T-002'], related: ['T-1110'], link_reasons: { 'T-1110': 'не та' } });
    expect(c.body).not.toContain('«Удаляемая»');
    expect(c.body).toContain('- связана с T-1110 «Другая» — не та');
    expect(c.body).toContain('- своя строка про T-111');
    // nothing about the id — nothing to change
    expect(withoutLinksTo({ ...t, parent: null, depends_on: [], related: ['T-1110'], link_reasons: undefined, body: LINKS(['- связана с T-1110 «Другая»']) } as Task, 'T-111')).toBeNull();
  });

  it('a section left without links says so; the old English lines go too', () => {
    const out = bodyWithoutLink(LINKS(['- related T-111 — старая строка']), 'T-111');
    expect(out).toContain('## Связи\n- связей нет\n\n## Критерии готовности');
    expect(bodyWithoutLink('## Задача\nтекст\n', 'T-111')).toBe('## Задача\nтекст\n');
  });
});

describe('deleteTask', () => {
  it('T-185: a card whose sessions are not session ids removes nothing outside the project', () => {
    const main = makeRepo();
    const id = addTask(main, 'Чужая карточка').id;
    // answers live in .qed/sessions/answers/<id>.json: «../../../outside» named <project>/outside.json, one more «../» — the folder above
    const outside = path.join(main, 'outside.json');
    const above = path.join(path.dirname(main), `${path.basename(main)}-above.json`);
    fs.writeFileSync(outside, 'моё');
    fs.writeFileSync(above, 'чужое');
    writeTask(main, { ...readTask(main, id), sessions: ['../../../outside', `../../../../${path.basename(main)}-above`, SID] });
    const r = deleteTask(main, id);
    expect(r.sessions).toEqual([SID]);
    expect(fs.readFileSync(outside, 'utf8')).toBe('моё');
    expect(fs.readFileSync(above, 'utf8')).toBe('чужое');
    fs.rmSync(above, { force: true });
  });

  it('a task in the queue: the card and its files go, links on the other cards go, the number goes to the next task', () => {
    const main = makeRepo();
    addTask(main, 'Старая закрытая');
    commit(main, 'card');
    addTask(main, 'Открытая');
    const doomed = addTask(main, 'Удаляемая').id;
    expect(doomed).toBe('T-003');
    // a closed card in git links to it, an open card not in git too
    linkTo(main, 'T-001', doomed, { status: 'done' });
    commit(main, 'closed card', ['.qed/tasks/T-001.md']);
    linkTo(main, 'T-002', doomed, { depends_on: [doomed] });
    writeFile(main, path.relative(main, path.join(taskImagesDir(main, doomed), '1.png')), 'png');
    writeFile(main, path.relative(main, path.join(reviewDir(main), `${doomed}.json`)), '{}');
    writeFile(main, path.relative(main, path.join(reviewDir(main), `${doomed}.r1.codex.md`)), 'ответ');
    writeFile(main, path.relative(main, path.join(reviewDir(main), 'T-0030.json')), '{}');
    writeFile(main, path.relative(main, path.join(releaseDir(main), `${doomed}.log`)), 'лог');
    const proof = writeFile(main, `.qed/sessions/resolutions/${doomed}/shown.json`, '{}');
    const otherProof = writeFile(main, '.qed/sessions/resolutions/T-002/shown.json', '{}');
    writeFile(main, `.qed/analysis/${doomed}.md`, '# разбор');
    writeFile(main, `.qed/decisions/D-2026-10-29-T003.md`, 'черновик');
    session(main, SID, doomed, 'ended');
    writeFile(main, path.relative(main, answerPath(main, SID)), '{}');
    session(main, SID2, 'T-002', 'ended');
    const closedUpdated = readTask(main, 'T-001').updated;

    const r = deleteTask(main, doomed);
    expect(r).toMatchObject({ id: doomed, title: 'Удаляемая', worktree: false, branch: false, sessions: [SID], committed: ['.qed/tasks/T-001.md'], warnings: [] });
    expect(r.unlinked.map((c) => c.id)).toEqual(['T-001', 'T-002']);
    expect(taskExists(main, doomed)).toBe(false);
    expect(fs.existsSync(proof)).toBe(false);
    expect(fs.existsSync(otherProof)).toBe(true);
    for (const p of [taskImagesDir(main, doomed), path.join(reviewDir(main), `${doomed}.json`), path.join(reviewDir(main), `${doomed}.r1.codex.md`), path.join(releaseDir(main), `${doomed}.log`), path.join(main, '.qed/analysis/T-003.md'), path.join(main, '.qed/decisions/D-2026-10-29-T003.md'), sessionPath(main, SID), answerPath(main, SID)])
      expect(fs.existsSync(p), p).toBe(false);
    // other tasks' files stay: a longer number, another session
    expect(fs.existsSync(path.join(reviewDir(main), 'T-0030.json'))).toBe(true);
    expect(fs.existsSync(sessionPath(main, SID2))).toBe(true);
    expect(readTask(main, 'T-002')).toMatchObject({ depends_on: [], related: [] });
    expect(readTask(main, 'T-002').link_reasons).toBeUndefined();
    expect(readTask(main, 'T-002').body).toContain('## Связи\n- связей нет\n');
    // the closed card: cleaned in one commit, its time kept (the order of «Готово»)
    expect(readTask(main, 'T-001')).toMatchObject({ related: [], updated: closedUpdated });
    expect(git(['status', '--porcelain', '--', '.qed/tasks/T-001.md'], main).stdout.trim()).toBe('');
    expect(git(['log', '-1', '--format=%s'], main).stdout.trim()).toBe('T-003: задача удалена');
    expect(nextTaskId(main)).toBe('T-003');
  });

  it('a task in work: its worktree with uncommitted work and its branch with commits go, its card in git leaves in a commit', () => {
    const main = makeRepo();
    const id = addTask(main, 'В работе').id;
    commit(main, 'card');
    setTaskStatus(main, id, 'doing');
    const wt = path.join(main, '.qed', 'wt', id);
    worktreeAdd(main, wt, `qed/${id}`);
    writeTask(wt, { ...readTask(wt, id), status: 'doing', sessions: [SID] });
    writeFile(wt, 'src/a.ts', 'export const a = 1;\n');
    commit(wt, 'work');
    writeFile(wt, 'src/b.ts', 'не закоммичено\n');
    session(wt, SID, id, 'ended');
    writePlan(main, { task: id, text: 'план удаляемой', files: ['src/a.ts'], at: new Date().toISOString() });
    addTold(main, id, ['behind:abc:src/a.ts']);

    const r = deleteTask(main, id);
    expect(r).toMatchObject({ worktree: true, branch: true, sessions: [SID], committed: [`.qed/tasks/${id}.md`] });
    expect(fs.existsSync(planPath(main, id))).toBe(false);
    expect(fs.existsSync(toldPath(main, id))).toBe(false);
    expect(fs.existsSync(wt)).toBe(false);
    expect(worktreeList(main).some((w) => w.branch === `qed/${id}`)).toBe(false);
    expect(git(['show-ref', '--verify', '--quiet', `refs/heads/qed/${id}`], main).code).not.toBe(0);
    expect(fs.existsSync(taskPath(main, id))).toBe(false);
    expect(git(['status', '--porcelain'], main).stdout.trim()).toBe('');
  });

  it('T-159: a worktree linked to the main checkout\'s node_modules goes, the packages stay', () => {
    const main = makeRepo();
    fs.appendFileSync(path.join(main, '.gitignore'), 'node_modules/\n', 'utf8');
    const pkg = writeFile(main, 'node_modules/pkg/index.js', 'x\n');
    const id = addTask(main, 'В работе со ссылкой').id;
    commit(main, 'card');
    setTaskStatus(main, id, 'doing');
    const wt = path.join(main, '.qed', 'wt', id);
    worktreeAdd(main, wt, `qed/${id}`);
    fs.symlinkSync(path.join(main, 'node_modules'), path.join(wt, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(wt, 'ui'));
    fs.symlinkSync(path.join(main, 'node_modules'), path.join(wt, 'ui', 'node_modules'), 'junction');

    expect(deleteTask(main, id)).toMatchObject({ worktree: true, branch: true });
    expect(fs.existsSync(wt)).toBe(false);
    expect(fs.readFileSync(pkg, 'utf8')).toBe('x\n');
  });

  it('T-170: another merge holding the lock — a queue task out of git goes at once; one git tracks, or a closed card links to, waits for the lock', () => {
    const main = makeRepo();
    const lock = path.join(main, '.git', 'qed-merge.lock');
    const held = `${process.ppid} ${Date.now()} other`;
    const wait = process.env.QED_MERGE_LOCK_WAIT_MS;
    process.env.QED_MERGE_LOCK_WAIT_MS = '0';
    try {
      // another process merges: its lock is taken (a live pid), and an announced hold (a release) is not waited for either
      fs.writeFileSync(lock, held);
      const open = addTask(main, 'Открытая').id;
      const doomed = addTask(main, 'Дубль').id;
      linkTo(main, open, doomed);
      expect(deleteTask(main, doomed)).toMatchObject({ id: doomed, committed: [], unlinked: [{ id: open }] });
      expect(taskExists(main, doomed)).toBe(false);
      expect(readTask(main, open).related).toEqual([]);
      expect(fs.readFileSync(lock, 'utf8')).toBe(held);

      // its card is in git: the deletion commits in the main checkout — the lock is needed and taken
      const inGit = addTask(main, 'В git').id;
      commit(main, 'card', [`.qed/tasks/${inGit}.md`]);
      expect(refusal(() => deleteTask(main, inGit))).toEqual([`${inGit} «В git»: не удалена — основную папку сейчас меняет другая команда QED (повторить — qed delete ${inGit})`]);
      expect(taskExists(main, inGit)).toBe(true);

      // a closed card links to it: a merge may be taking that card's branch right now
      const linked = addTask(main, 'Со связью от закрытой').id;
      const closed = addTask(main, 'Закрытая').id;
      linkTo(main, closed, linked, { status: 'done' });
      fs.writeFileSync(lock, `${process.ppid} ${Date.now()} other ${Date.now() + 60_000}`);
      const t0 = Date.now();
      expect(refusal(() => deleteTask(main, linked))[0]).toMatch(/не удалена — основную папку сейчас меняет другая команда QED/);
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(readTask(main, closed).related).toEqual([linked]);

      // the lock free: both go as before
      fs.rmSync(lock);
      expect(deleteTask(main, inGit).committed).toEqual([`.qed/tasks/${inGit}.md`]);
      expect(deleteTask(main, linked).unlinked).toEqual([{ id: closed, title: 'Закрытая' }]);
    } finally {
      fs.rmSync(lock, { force: true });
      if (wait === undefined) delete process.env.QED_MERGE_LOCK_WAIT_MS;
      else process.env.QED_MERGE_LOCK_WAIT_MS = wait;
    }
  });

  it('refuses a closed or cancelled task, a working session, a running second opinion — and removes nothing', () => {
    const main = makeRepo();
    const done = addTask(main, 'Закрытая').id;
    writeTask(main, { ...readTask(main, done), status: 'done' });
    const dropped = addTask(main, 'Отменённая').id;
    writeTask(main, { ...readTask(main, dropped), status: 'dropped' });
    expect(refusal(() => deleteTask(main, done))).toEqual(['T-001 «Закрытая» готова — удалить можно только задачу из очереди или в работе']);
    expect(refusal(() => deleteTask(main, dropped))[0]).toMatch(/^T-002 «Отменённая» отменена — удалить можно только/);
    expect(refusal(() => deleteTask(main, 'T-009'))).toEqual(['задачи T-009 нет — удалять нечего']);

    const live = addTask(main, 'С сессией').id;
    session(main, SID, live, 'running', process.pid);
    expect(refusal(() => deleteTask(main, live))[0]).toMatch(/с ней работает сессия → закрой терминал задачи/);
    expect(taskExists(main, live)).toBe(true);

    const reviewed = addTask(main, 'Со вторым мнением').id;
    writeReview(main, { task: reviewed, status: 'running', round: 1, kind: 'code', started: new Date().toISOString(), pid: process.pid, snapshot: '', base: '', helpers: [] } as never);
    expect(refusal(() => deleteTask(main, reviewed))[0]).toMatch(/идёт второе мнение → останови его/);
    expect(taskExists(main, reviewed)).toBe(true);
  });

  it('`qed delete --json` prints only JSON; the human output names the task first', async () => {
    const main = makeRepo();
    addTask(main, 'Первая');
    linkTo(main, 'T-001', 'T-002');
    addTask(main, 'Вторая');
    const j = await runCli(['--repo', main, 'delete', 'T-002', '--json']);
    expect(j.error).toBeNull();
    expect(JSON.parse(j.stdout)).toMatchObject({ id: 'T-002', title: 'Вторая', unlinked: [{ id: 'T-001', title: 'Первая' }] });
    addTask(main, 'Третья');
    const h = await runCli(['--repo', main, 'delete', 'T-002']);
    expect(h.error).toBeNull();
    expect(h.stdout.split('\n')[0]).toBe('T-002 «Третья» удалена насовсем');
  });
});
