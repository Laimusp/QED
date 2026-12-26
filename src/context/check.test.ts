import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure, buildProgram } from '../cli.js';
import { readTask, writeTask } from '../shared/store.js';
import { type CheckItem, checkRepo, renderCheck } from './check.js';
import { commitAt, fixtureRepo, makeRecord, taskWorktree } from './helpers-testkit.js';

const NOW = new Date('2026-10-21T12:00:00+03:00');
const kind = (items: CheckItem[], k: CheckItem['kind']) => items.filter((x) => x.kind === k);

async function cli(args: string[]): Promise<{ code: number; out: string; lines: string[] }> {
  const chunks: string[] = [];
  const orig = process.stdout.write;
  process.stdout.write = ((c: string | Uint8Array) => {
    chunks.push(String(c));
    return true;
  }) as typeof process.stdout.write;
  try {
    await buildProgram().parseAsync(['node', 'qed', ...args]);
    return { code: 0, out: chunks.join(''), lines: [] };
  } catch (e) {
    if (e instanceof ValidationFailure) return { code: 1, out: chunks.join(''), lines: e.lines };
    throw e;
  } finally {
    process.stdout.write = orig;
  }
}

describe('check', () => {
  it('reports nothing for the clean fixture repo', () => {
    expect(checkRepo(fixtureRepo(), { now: NOW })).toEqual([]);
  });

  it('reports dangling refs, cycles, inactive doing, merge pending, conflicts and broken files', () => {
    const root = fixtureRepo();
    writeTask(root, { ...readTask(root, 'T-003'), depends_on: ['T-002', 'T-999'], decisions: ['D-2026-01-01-T003'] }, { touch: false });
    writeTask(root, { ...readTask(root, 'T-001'), parent: 'T-003' }, { touch: false });
    writeTask(
      root,
      { ...readTask(root, 'T-002'), depends_on: ['T-003'], sessions: [], merge: 'pending', updated: '2026-10-01T10:00:00+03:00' },
      { touch: false },
    );
    makeRecord(root, { id: 'D-2026-10-20-T001', task: 'T-001', files: ['src/shared/store.ts'], tags: ['Storage'] });
    makeRecord(root, { id: 'D-2026-10-20-T001-2', task: 'T-001', files: ['./src/shared/store.ts'], tags: ['storage'], supersedes: ['D-2026-10-20-T001'] });
    makeRecord(root, { id: 'D-2026-10-20-T002', task: 'T-002', files: ['src/shared/store.ts'], tags: ['other'], supersedes: ['D-2026-01-01-T002'] });
    fs.writeFileSync(path.join(root, '.qed', 'decisions', 'D-2026-10-21-T003.md'), 'garbage', 'utf8');

    const items = checkRepo(root, { now: NOW });

    expect(kind(items, 'dangling').map((x) => x.message)).toEqual(
      expect.arrayContaining([
        'T-003 «Инвалидация кэша по вебхуку»: зависит от T-999 — такой задачи нет',
        'T-003 «Инвалидация кэша по вебхуку»: в списке «решения» D-2026-01-01-T003 — такой записи нет',
        'D-2026-10-20-T002 «Запись D-2026-10-20-T002»: заменяет D-2026-01-01-T002 — такой записи нет',
      ]),
    );
    expect(kind(items, 'dangling')).toHaveLength(3);

    const cycles = kind(items, 'cycle').map((x) => x.message);
    expect(cycles).toHaveLength(2);
    expect(cycles).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^«входит в» по кругу: T-00\d «[^»]+» → T-00\d «[^»]+» → T-00\d «[^»]+» → T-00\d$/),
        expect.stringMatching(/^«зависит от» по кругу: T-00\d «[^»]+» → T-00\d «[^»]+» → T-00\d$/),
      ]),
    );
    for (const c of cycles) expect(c).not.toMatch(/parent|depends_on/);

    expect(kind(items, 'inactive').map((x) => x.message)).toEqual([
      'T-002 «Кэш ответов API» в работе, но сессий у неё не было',
      'T-002 «Кэш ответов API» в работе, но не менялась с 01.10.2026 — больше 7 дней',
    ]);
    expect(kind(items, 'merge').map((x) => [x.id, x.message])).toEqual([['T-002', 'T-002 «Кэш ответов API» — влить её можно кнопкой «Влить ветку» на карточке']]);

    // D-2026-10-15-T001 (storage, store.ts) conflicts with both new T-001 records; those two are a supersedes pair; D-…-T002 shares no tag
    const conflicts = kind(items, 'conflict').map((x) => [x.id, ...x.ids].sort().join('+'));
    expect(conflicts.sort()).toEqual(['D-2026-10-15-T001+D-2026-10-20-T001', 'D-2026-10-15-T001+D-2026-10-20-T001-2']);
    expect(kind(items, 'conflict').map((x) => x.message)).toContain(
      'D-2026-10-15-T001 «Markdown-файл на сущность с YAML frontmatter…» и D-2026-10-20-T001 «Запись D-2026-10-20-T001»: общие файлы (src/shared/store.ts) и ключевые слова (storage), но ни одна не заменяет другую',
    );

    expect(kind(items, 'broken').map((x) => x.id)).toEqual(['D-2026-10-21-T003.md']);
    expect(kind(items, 'broken')[0].message).toContain('нет шапки');

    const lines = renderCheck(items);
    expect(lines).toHaveLength(items.length);
    for (const l of lines) expect(l).toMatch(/^\[(устарела|противоречие|висячая ссылка|цикл|без движения|ветка не влита|файл не читается)\] /);
    for (const l of lines) expect(l).not.toMatch(/\b(?:stale|doing|merge|pending|supersedes|parent|depends_on|related)\b/);
  });

  it('flags stale accepted records only when --stale is enabled', async () => {
    const root = fixtureRepo({ commit: false });
    fs.mkdirSync(path.join(root, 'src', 'shared'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'shared', 'store.ts'), 'v1\n');
    commitAt(root, 'T-001: хранилище [D-2026-10-15-T001]', '2026-10-15T12:00:00+03:00');
    expect(kind(checkRepo(root, { now: NOW, stale: true }), 'stale')).toEqual([]);
    fs.writeFileSync(path.join(root, 'src', 'shared', 'store.ts'), 'v2\n');
    commitAt(root, 'later', '2026-10-20T12:00:00+03:00');
    // Default check skips slow git stale scan
    expect(kind(checkRepo(root, { now: NOW }), 'stale')).toEqual([]);
    const stale = kind(checkRepo(root, { now: NOW, stale: true }), 'stale');
    const msg = 'D-2026-10-15-T001 «Markdown-файл на сущность с YAML frontmatter…» — файлы изменены после записи: src/shared/store.ts';
    expect(stale).toEqual([{ kind: 'stale', id: 'D-2026-10-15-T001', ids: [], message: msg }]);
    expect(renderCheck(stale)).toEqual([`[устарела] ${msg}`]);

    // CLI: default `qed check` is clean, `qed check --stale` reports stale
    writeTask(root, readTask(root, 'T-002'));
    expect(await cli(['--repo', root, 'check'])).toEqual({ code: 0, out: 'нарушений нет\n', lines: [] });
    const withStale = await cli(['--repo', root, 'check', '--stale']);
    expect(withStale.code).toBe(1);
    expect(withStale.lines).toEqual([`[устарела] ${msg}`]);
  });

  it('T-280: detects record contradictions by keywords (and legacy tags) and unmerged branches in conflict/failed', () => {
    const main = fixtureRepo();
    // Two modern records with empty tags and shared keywords + shared file
    makeRecord(main, { id: 'D-2026-11-01-T001', task: 'T-001', files: ['src/cache.ts'], tags: [], keywords: ['Кэш', 'ttl'] });
    makeRecord(main, { id: 'D-2026-11-02-T002', task: 'T-002', files: ['src/cache.ts'], tags: [], keywords: ['кэш', 'память'] });
    // Mixed: new record with keywords vs fixture D-2026-10-15-T001 with legacy tags: [storage]
    makeRecord(main, { id: 'D-2026-11-03-T003', task: 'T-003', files: ['src/shared/store.ts'], tags: [], keywords: ['Storage'] });

    // Unmerged states: conflict on main card, waiting ignored, failed in live worktree card
    writeTask(main, { ...readTask(main, 'T-001'), merge: 'conflict' }, { touch: false });
    writeTask(main, { ...readTask(main, 'T-002'), merge: 'waiting' }, { touch: false });
    const wt = taskWorktree(main, 'T-003');
    writeTask(wt, { ...readTask(wt, 'T-003'), status: 'done', merge: 'failed' }, { touch: false });

    const items = checkRepo(main, { now: NOW });
    const conflicts = kind(items, 'conflict');
    expect(conflicts.map((x) => [x.id, ...x.ids].sort().join('+')).sort()).toEqual([
      'D-2026-10-15-T001+D-2026-11-03-T003',
      'D-2026-11-01-T001+D-2026-11-02-T002',
    ]);
    expect(conflicts.map((x) => x.message)).toContain(
      'D-2026-11-01-T001 «Запись D-2026-11-01-T001» и D-2026-11-02-T002 «Запись D-2026-11-02-T002»: общие файлы (src/cache.ts) и ключевые слова (кэш), но ни одна не заменяет другую',
    );

    const merges = kind(items, 'merge');
    expect(merges.map((x) => x.id)).toEqual(['T-001', 'T-003']);
    expect(merges[0].message).toContain('конфликт с основной веткой');
    expect(merges[1].message).toContain('слияние не прошло проверку');
    for (const l of renderCheck(merges)) {
      expect(l).toMatch(/^\[ветка не влита\] /);
      expect(l).not.toMatch(/\b(?:conflict|failed|pending|waiting)\b/);
    }
  });

  it('a record the task builds on that no folder has is a dangling link; one the main checkout has is not', () => {
    const main = fixtureRepo();
    const wt = taskWorktree(main, 'T-003');
    makeRecord(main, { id: 'D-2026-10-21-T001', task: 'T-001', title: 'Закрыт после рабочей копии' });
    writeTask(
      wt,
      {
        ...readTask(wt, 'T-003'),
        builds_on: [
          { decision: 'D-2026-10-21-T001', reason: 'есть в основной папке' },
          { decision: 'D-2026-10-15-T001', reason: 'есть здесь' },
          { decision: 'D-2099-01-01-T001', reason: 'нет нигде' },
        ],
      },
      { touch: false },
    );
    const dangling = kind(checkRepo(wt, { now: NOW }), 'dangling');
    expect(dangling).toEqual([
      { kind: 'dangling', id: 'T-003', ids: ['D-2099-01-01-T001'], message: 'T-003 «Инвалидация кэша по вебхуку»: опирается на D-2099-01-01-T001 — такой записи нет' },
    ]);
    expect(renderCheck(dangling)).toEqual(['[висячая ссылка] T-003 «Инвалидация кэша по вебхуку»: опирается на D-2099-01-01-T001 — такой записи нет']);
    // a record of the copy replacing one the main checkout has is not dangling either
    makeRecord(wt, { id: 'D-2026-10-22-T003', task: 'T-003', supersedes: ['D-2026-10-21-T001'] });
    expect(kind(checkRepo(wt, { now: NOW }), 'dangling').map((x) => x.ids)).toEqual([['D-2099-01-01-T001']]);
  });

  it('does not report a diamond of depends_on as a cycle', () => {
    const root = fixtureRepo();
    writeTask(root, { ...readTask(root, 'T-003'), depends_on: ['T-001', 'T-002'] }, { touch: false });
    writeTask(root, { ...readTask(root, 'T-002'), depends_on: ['T-001'] }, { touch: false });
    expect(kind(checkRepo(root, { now: NOW }), 'cycle')).toEqual([]);
  });

  it('CLI: «нарушений нет» with exit 0, list with exit 1, --json always JSON', async () => {
    const root = fixtureRepo();
    // the CLI checks against today: the task in work was just touched, not «без движения»
    writeTask(root, readTask(root, 'T-002'));
    const ok = await cli(['--repo', root, 'check']);
    expect(ok).toEqual({ code: 0, out: 'нарушений нет\n', lines: [] });
    writeTask(root, { ...readTask(root, 'T-003'), parent: 'T-777' }, { touch: false });
    const bad = await cli(['--repo', root, 'check']);
    expect(bad.code).toBe(1);
    expect(bad.out).toBe('');
    expect(bad.lines).toEqual(['[висячая ссылка] T-003 «Инвалидация кэша по вебхуку»: входит в T-777 — такой задачи нет']);
    const json = await cli(['--repo', root, 'check', '--json']);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toMatchObject({ ok: false, items: [{ kind: 'dangling', id: 'T-003', ids: ['T-777'] }] });
    expect(json.lines).toEqual([]);
  });
});
