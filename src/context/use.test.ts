import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure, buildProgram } from '../cli.js';
import { LIMITS, claimsDone } from '../shared/schema.js';
import { newTask, readRecord, readTask, writeRecord, writeTask } from '../shared/store.js';
import { commitAt, fixtureRepo, makeRecord, taskWorktree } from './helpers-testkit.js';

/** Runs `qed …` in-process: stdout, stderr and the refusal lines (exit 1). */
async function cli(args: string[]): Promise<{ code: number; out: string; err: string; lines: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const o = process.stdout.write;
  const e = process.stderr.write;
  process.stdout.write = ((c: string | Uint8Array) => (out.push(String(c)), true)) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => (err.push(String(c)), true)) as typeof process.stderr.write;
  try {
    await buildProgram().parseAsync(['node', 'qed', ...args]);
    return { code: 0, out: out.join(''), err: err.join(''), lines: [] };
  } catch (x) {
    if (x instanceof ValidationFailure) return { code: 1, out: out.join(''), err: err.join(''), lines: x.lines };
    throw x;
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

const T3 = 'T-003 «Инвалидация кэша по вебхуку»';
const A = 'D-2026-10-20-T001';
const A_REF = `${A} «Формат хранения — markdown»`;

/** The fixture repo with an accepted analysis record of T-001 (a closed task). */
function repo(): string {
  const root = fixtureRepo();
  makeRecord(root, { id: A, task: 'T-001', class: 1, title: 'Формат хранения — markdown', files: ['.qed/analysis/T-001.md'] });
  return root;
}

describe('qed use', () => {
  it('the task builds on the record by hand: the entry, its reason, «Связи», one line of output', async () => {
    const root = repo();
    const r = await cli(['--repo', root, 'use', 'T-003', A, '--reason', 'формат хранения уже выбран.']);
    expect(r).toMatchObject({ code: 0, err: '' });
    expect(r.out).toBe(`${T3}: опирается на ${A_REF} — формат хранения уже выбран\n`);
    expect(claimsDone(r.out)).toBe(false);
    const t = readTask(root, 'T-003');
    expect(t.builds_on).toEqual([{ decision: A, reason: 'формат хранения уже выбран', manual: true }]);
    expect(t.body).toContain(`## Связи\n- опирается на ${A_REF} — формат хранения уже выбран\n- входит в и зависит от T-002 «Кэш ответов API»\n`);
    expect(fs.readFileSync(t.path, 'utf8')).toContain(`builds_on:\n  - decision: ${A}\n    reason: формат хранения уже выбран\n    manual: true\n`);
    // once more without a reason: the reason stays; with one: it changes; «Связи» keeps one line
    await cli(['--repo', root, 'use', 'T-003', A]);
    expect(readTask(root, 'T-003').builds_on).toEqual([{ decision: A, reason: 'формат хранения уже выбран', manual: true }]);
    const j = await cli(['--repo', root, 'use', 'T-003', A, '--reason', 'другая причина', '--json']);
    expect(j.code).toBe(0);
    expect(JSON.parse(j.out)).toEqual({ ok: true, task: 'T-003', builds_on: [{ decision: A, reason: 'другая причина', manual: true }] });
    expect(readTask(root, 'T-003').body.match(/- опирается на /g)).toHaveLength(1);
  });

  it('an entry the link search set becomes the person’s (a repeated search keeps it); its reason stays unless given', async () => {
    const root = repo();
    writeTask(root, { ...readTask(root, 'T-003'), builds_on: [{ decision: A, reason: 'из поиска связей' }] });
    const r = await cli(['--repo', root, 'use', 'T-003', A]);
    expect(r.out).toBe(`${T3}: опирается на ${A_REF} — из поиска связей\n`);
    expect(readTask(root, 'T-003').builds_on).toEqual([{ decision: A, reason: 'из поиска связей', manual: true }]);
  });

  it('a reason longer than the limit is cut, with a warning on stderr; the JSON stays clean', async () => {
    const root = repo();
    const long = `формат хранения задач уже выбран и проверен ${'на всех задачах доски '.repeat(4)}`;
    const r = await cli(['--repo', root, 'use', 'T-003', A, '--reason', long, '--json']);
    expect(r.code).toBe(0);
    const reason = JSON.parse(r.out).builds_on[0].reason as string;
    expect(reason.length).toBeLessThanOrEqual(LIMITS.reasonChars);
    expect(reason.endsWith('…')).toBe(true);
    expect(r.err).toBe(`предупреждение: причина длиннее ${LIMITS.reasonChars} символов — обрезана\n`);
  });

  it('refuses: no such task, a closed task, no such record, its own record, a rejected, a replaced, a draft one', async () => {
    const root = repo();
    makeRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', title: 'Отклонённый выбор', status: 'rejected' });
    makeRecord(root, { id: 'D-2026-10-22-T001', task: 'T-001', title: 'Новый формат', supersedes: [A] });
    writeRecord(root, { ...readRecord(root, A), status: 'superseded' });
    const refused = async (...args: string[]) => {
      const r = await cli(['--repo', root, 'use', ...args]);
      expect(r.code).toBe(1);
      expect(r.out).toBe('');
      return r.lines;
    };
    expect(await refused('T-999', A)).toEqual(['задача T-999 не найдена']);
    expect(await refused('../T-003', A)).toEqual(['задача ../T-003 не найдена']);
    expect(await refused('T-001', 'D-2026-10-18-T002')).toEqual(['T-001 «Хранилище задач и решений в репо» готова — карточку можно менять, только пока задача в очереди или в работе']);
    expect(await refused('T-003', 'D-2099-01-01-T001')).toEqual(['запись D-2099-01-01-T001 не найдена ни в папке задачи, ни в основной папке']);
    expect(await refused('T-002', 'D-2026-10-18-T002')).toEqual([
      'D-2026-10-18-T002 «Map с TTL внутри процесса вместо Redis» — запись самой задачи T-002 «Кэш ответов API» → опираться можно только на записи других задач',
    ]);
    expect(await refused('T-003', 'D-2026-10-21-T001')).toEqual(['D-2026-10-21-T001 «Отклонённый выбор» отклонена — опираться на неё нельзя']);
    expect(await refused('T-003', A)).toEqual([`${A_REF} заменена записью D-2026-10-22-T001 «Новый формат» → привяжи её (qed use T-003 D-2026-10-22-T001)`]);
    expect(await refused('T-003', 'D-2026-10-18-T002')).toEqual([
      'D-2026-10-18-T002 «Map с TTL внутри процесса вместо Redis» — черновик: поставь в записи status: accepted (класс 2 — provisional) и повтори; запись чужой задачи — привяжи после её закрытия',
    ]);
    // --json: the refusal as JSON on stdout, the same line for stderr (the server shows it from there)
    const j = await cli(['--repo', root, 'use', 'T-003', 'D-2099-01-01-T001', '--json']);
    expect(j.code).toBe(1);
    expect(JSON.parse(j.out)).toEqual({ ok: false, task: 'T-003', error: 'запись D-2099-01-01-T001 не найдена ни в папке задачи, ни в основной папке' });
    expect(j.lines).toEqual(['запись D-2099-01-01-T001 не найдена ни в папке задачи, ни в основной папке']);
    writeTask(root, { ...readTask(root, 'T-003'), status: 'dropped' });
    expect(await refused('T-003', 'D-2026-10-22-T001')).toEqual([`${T3} отменена — карточку можно менять, только пока задача в очереди или в работе`]);
    expect(readTask(root, 'T-003').builds_on).toBeUndefined();
  });

  it('finds the record in the main checkout from a task worktree, and in the folder it runs in (an analysis closed in its own worktree)', async () => {
    const main = fixtureRepo();
    const wt3 = taskWorktree(main, 'T-003');
    // closed in the main checkout after T-003's worktree was made
    makeRecord(main, { id: A, task: 'T-001', title: 'Формат хранения — markdown' });
    const r = await cli(['--repo', main, 'use', 'T-003', A]);
    expect(r.code).toBe(0);
    expect(r.out).toBe(`${T3}: опирается на ${A_REF}\n`);
    expect(readTask(wt3, 'T-003').builds_on).toEqual([{ decision: A, reason: '', manual: true }]);
    expect(readTask(main, 'T-003').builds_on).toBeUndefined(); // the card of the worktree is the live one

    // an analysis closed in its own worktree, its branch not merged yet: `qed use` run from there
    const t5 = newTask(main, { title: 'Ещё одна задача' });
    const wt2 = taskWorktree(main, 'T-002');
    makeRecord(wt2, { id: 'D-2026-10-23-T002', task: 'T-002', title: 'Кэш на диске' });
    const fromAnalysis = await cli(['--repo', wt2, 'use', t5.id, 'D-2026-10-23-T002', '--reason', 'кэш уже выбран']);
    expect(fromAnalysis.code).toBe(0);
    expect(fromAnalysis.out).toBe(`${t5.id} «Ещё одна задача»: опирается на D-2026-10-23-T002 «Кэш на диске» — кэш уже выбран\n`);
    expect(readTask(main, t5.id).builds_on).toEqual([{ decision: 'D-2026-10-23-T002', reason: 'кэш уже выбран', manual: true }]);
    expect(fs.existsSync(path.join(main, '.qed', 'decisions', 'D-2026-10-23-T002.md'))).toBe(false);
  });
});

describe('qed use from the task’s own worktree', () => {
  it('works there; a record its copy still calls standing is refused once the main checkout replaced it', async () => {
    const main = fixtureRepo();
    makeRecord(main, { id: A, task: 'T-001', title: 'Формат хранения — markdown' });
    commitAt(main, `T-001: формат [${A}]`, '2026-10-20T12:00:00+03:00');
    const wt = taskWorktree(main, 'T-003');
    const ok = await cli(['--repo', wt, 'use', 'T-003', A, '--reason', 'формат выбран']);
    expect(ok.out).toBe(`${T3}: опирается на ${A_REF} — формат выбран\n`);
    expect(readTask(wt, 'T-003').builds_on).toEqual([{ decision: A, reason: 'формат выбран', manual: true }]);
    // the main checkout replaces it afterwards; the copy in the worktree still says «действует»
    makeRecord(main, { id: 'D-2026-10-22-T002', task: 'T-002', title: 'Новый формат', supersedes: [A] });
    writeRecord(main, { ...readRecord(main, A), status: 'superseded' });
    expect(readRecord(wt, A).status).toBe('accepted');
    expect((await cli(['--repo', wt, 'unuse', 'T-003', A])).code).toBe(0);
    const r = await cli(['--repo', wt, 'use', 'T-003', A]);
    expect(r.lines).toEqual([`${A_REF} заменена записью D-2026-10-22-T002 «Новый формат» → привяжи её (qed use T-003 D-2026-10-22-T002)`]);
    expect((await cli(['--repo', wt, 'use', 'T-003', 'D-2026-10-22-T002'])).out).toBe(`${T3}: опирается на D-2026-10-22-T002 «Новый формат»\n`);
  });
});

describe('qed unuse', () => {
  it('the task no longer builds on the record: the entry and its line go, other entries stay', async () => {
    const root = repo();
    makeRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', title: 'Второй выбор' });
    writeTask(root, {
      ...readTask(root, 'T-003'),
      builds_on: [
        { decision: A, reason: 'формат', manual: true },
        { decision: 'D-2026-10-21-T001', reason: 'из поиска связей' },
      ],
    });
    await cli(['--repo', root, 'use', 'T-003', 'D-2026-10-21-T001']); // «Связи» written with both
    const r = await cli(['--repo', root, 'unuse', 'T-003', A]);
    expect(r).toMatchObject({ code: 0, err: '' });
    expect(r.out).toBe(`${T3}: больше не опирается на ${A_REF}\n`);
    let t = readTask(root, 'T-003');
    expect(t.builds_on).toEqual([{ decision: 'D-2026-10-21-T001', reason: 'из поиска связей', manual: true }]);
    expect(t.body).not.toContain(A);
    expect(t.body).toContain('- опирается на D-2026-10-21-T001 «Второй выбор» — из поиска связей\n');
    const j = await cli(['--repo', root, 'unuse', 'T-003', 'D-2026-10-21-T001', '--json']);
    expect(JSON.parse(j.out)).toEqual({ ok: true, task: 'T-003', builds_on: [] });
    t = readTask(root, 'T-003');
    expect(t.builds_on).toBeUndefined();
    expect(fs.readFileSync(t.path, 'utf8')).not.toContain('builds_on');
    expect(t.body).not.toContain('опирается на');
  });

  it('refuses: the record is not in the list, the task is closed, no such task', async () => {
    const root = repo();
    const r = await cli(['--repo', root, 'unuse', 'T-003', A]);
    expect(r.code).toBe(1);
    expect(r.lines).toEqual([`${T3} не опирается на ${A_REF} — убирать нечего`]);
    expect((await cli(['--repo', root, 'unuse', 'T-003', 'D-2099-01-01-T001'])).lines).toEqual([`${T3} не опирается на D-2099-01-01-T001 — убирать нечего`]);
    writeTask(root, { ...readTask(root, 'T-001'), builds_on: [{ decision: 'D-2026-10-18-T002', reason: '' }] });
    expect((await cli(['--repo', root, 'unuse', 'T-001', 'D-2026-10-18-T002'])).lines).toEqual([
      'T-001 «Хранилище задач и решений в репо» готова — карточку можно менять, только пока задача в очереди или в работе',
    ]);
    expect((await cli(['--repo', root, 'unuse', 'T-999', A])).lines).toEqual(['задача T-999 не найдена']);
    const j = await cli(['--repo', root, 'unuse', 'T-003', A, '--json']);
    expect(JSON.parse(j.out)).toEqual({ ok: false, task: 'T-003', error: `${T3} не опирается на ${A_REF} — убирать нечего` });
  });

  it('removes an entry whose record is gone (a dangling one)', async () => {
    const root = repo();
    writeTask(root, { ...readTask(root, 'T-003'), builds_on: [{ decision: 'D-2026-01-01-T009', reason: '' }] });
    const r = await cli(['--repo', root, 'unuse', 'T-003', 'D-2026-01-01-T009']);
    expect(r.out).toBe(`${T3}: больше не опирается на D-2026-01-01-T009\n`);
    expect(readTask(root, 'T-003').builds_on).toBeUndefined();
  });
});
