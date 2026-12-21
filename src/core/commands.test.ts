import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../cli.js';
import { commit } from '../shared/git.js';
import { initCachedTestRepo } from '../../test/helpers/repo.js';
import { PACKAGE_ROOT } from '../shared/self.js';
import { readTask } from '../shared/store.js';
import { isolateHome, putRecord, read, runCli, tmpDir, writeFile } from './testkit.js';

const FAKE_CLAUDE = path.join(PACKAGE_ROOT, 'fixtures', 'fake-claude.mjs');

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

const parse = (s: string) => JSON.parse(s) as any;

describe('CLI in-process, --json is the only stdout', () => {
  it('init → new → start → class → draft → validate → done → index → pause/drop/accept', async () => {
    const root = tmpDir('qed-cli-');
    initCachedTestRepo(root);
    const R = ['--repo', root];

    let r = await runCli(['init', ...R, '--json']);
    expect(r.error).toBeNull();
    expect(parse(r.stdout)).toMatchObject({ created: true, gitignore: true, index: true, git: true });
    expect(fs.existsSync(path.join(root, '.qed', 'config.yaml'))).toBe(true);
    expect(read(path.join(root, '.gitignore'))).toMatch(/\.qed\/sessions\/\n\.qed\/wt\//);
    r = await runCli(['init', ...R]);
    expect(r.stdout).toBe(`.qed/ уже есть: ${root}\n.gitignore: без изменений\nINDEX.md: уже есть\n`);
    commit(root, 'qed init');

    r = await runCli(['new', 'Кэш ответов API\nПодробности.', '--tags', 'cache, api', '--no-ai', '--json', ...R]);
    expect(r.error).toBeNull();
    const task = parse(r.stdout);
    expect(task).toMatchObject({ id: 'T-001', title: 'Кэш ответов API', status: 'backlog', tags: ['cache', 'api'], linked: false });
    expect(task.body).toMatch(/## Задача\nКэш ответов API\nПодробности\./);
    r = await runCli(['new', 'Вторая', '--no-ai', '--depends', 'T-001', ...R]);
    expect(r.stdout).toBe('создана T-002 «Вторая»\nсвязи: зависит от T-001 «Кэш ответов API»\nпоиск связей: не запускался (флаг --no-ai)\n');
    r = await runCli(['new', 'Третья', '--no-ai', '--parent', 'T-077', '--depends', 'x', ...R]);
    expect(r.error).toBeInstanceOf(ValidationFailure);
    expect((r.error as ValidationFailure).lines).toEqual([
      'входит в: задача T-077 не найдена (флаг --parent)',
      'зависит от: «x» — не номер задачи вида T-042 (флаг --depends)',
    ]);
    r = await runCli(['new', 'Четвёртая', '--no-ai', '--related', 'T-001,T-001,T-001,T-001', ...R]);
    expect((r.error as ValidationFailure).lines).toEqual(['связана с: 4 задачи, а можно не больше 3 (флаг --related)']);
    r = await runCli(['new', '   ', '--no-ai', ...R]);
    expect((r.error as ValidationFailure).lines).toEqual(['текст задачи пустой — напиши, что нужно сделать']);

    // link subprocess with a failing fake claude (never the real one): exit 1 → warning on stderr, `qed new` exit 0
    const bin = process.env.QED_CLAUDE_BIN;
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_FAIL = '1';
    try {
      r = await runCli(['new', 'С ИИ', '--json', ...R]);
    } finally {
      if (bin === undefined) delete process.env.QED_CLAUDE_BIN;
      else process.env.QED_CLAUDE_BIN = bin;
      delete process.env.QED_FAKE_FAIL;
    }
    expect(r.error).toBeNull();
    expect(parse(r.stdout)).toMatchObject({ id: 'T-003', linked: false });
    expect(r.stderr).toMatch(/^связи не определены: .+ \(повторить — qed link T-003\)\n$/);

    r = await runCli(['start', 'T-002', ...R]);
    expect((r.error as ValidationFailure).lines).toEqual(['T-002 «Вторая» ждёт незакрытую задачу: T-001 «Кэш ответов API» (в очереди) (начать всё равно — флаг --force)']);
    r = await runCli(['start', 'T-001', '--session', '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', ...R]);
    expect(r.stdout).toBe('T-001 «Кэш ответов API» → в работе\nсессия: 1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d\n');
    r = await runCli(['start', 'T-002', '--force', ...R]);
    expect(r.stdout).toBe('T-002 «Вторая» → в работе\nначата, хотя не закрыта: T-001 «Кэш ответов API» (в работе)\n');
    expect(readTask(root, 'T-002').status).toBe('doing');

    writeFile(root, 'src/a.ts', 'a\n');
    r = await runCli(['class', '--json', ...R]);
    expect(parse(r.stdout)).toMatchObject({ class: 0, triggers: [], files: ['src/a.ts'], task: null });
    r = await runCli(['class', 'T-001', ...R]);
    expect(r.stdout).toBe('класс 0\nизменённых файлов: 1\n');

    r = await runCli(['draft', 'T-001', '--class', '1', '--json', ...R]);
    expect(r.error).toBeNull();
    const d = parse(r.stdout);
    expect(d).toMatchObject({ task: 'T-001', class: 1, detected: 0 });
    expect(fs.existsSync(d.path)).toBe(true);
    r = await runCli(['draft', 'T-001', '--class', '7', ...R]);
    expect(r.error).toBeInstanceOf(Error);
    expect(r.error).not.toBeInstanceOf(ValidationFailure);

    r = await runCli(['validate', 'T-001', '--json', ...R]);
    expect(r.error).toBeInstanceOf(ValidationFailure);
    const vj = parse(r.stdout);
    expect(vj.ok).toBe(false);
    expect(vj.violations.length).toBeGreaterThan(2);
    expect(vj.violations[0]).toMatch(new RegExp(`^${d.id}: `));
    fs.rmSync(d.path);

    r = await runCli(['validate', 'T-001', ...R]);
    expect((r.error as ValidationFailure).lines).toEqual(['у задачи T-001 «Кэш ответов API» нет записей решения (создать черновик — qed draft T-001)']);

    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', cls: 1, evidence: ['test: node -e "process.exit(0)" → exit 0', 'code: src/a.ts:1@HEAD'] });
    r = await runCli(['validate', 'D-2026-10-21-T001', '--run', ...R]);
    expect(r.error).toBeNull();
    expect(r.stdout).toBe('D-2026-10-21-T001: нарушений нет\n');
    r = await runCli(['validate', path.join('.qed', 'decisions', 'D-2026-10-21-T001.md'), '--json', ...R]);
    expect(parse(r.stdout)).toEqual({ ok: true, records: [{ id: 'D-2026-10-21-T001', path: expect.any(String), violations: [], warnings: expect.any(Array) }] });

    r = await runCli(['done', 'T-001', '--json', ...R]);
    expect(r.error).toBeNull();
    const dj = parse(r.stdout);
    expect(dj.task.status).toBe('done');
    expect(dj.commit.message).toBe('T-001: Кэш ответов API [D-2026-10-21-T001]');
    expect(dj.merge).toEqual({ mode: 'none', reason: 'основной checkout' });
    expect(dj.promote.ok).toBe(true); // context module merged: promote runs (nothing reusable → no-op)
    expect(dj.lines).toBeUndefined();
    expect(r.stderr).not.toMatch(/promote: не выполнен/);
    r = await runCli(['done', 'T-001', ...R]);
    expect((r.error as ValidationFailure).lines).toEqual(['T-001 «Кэш ответов API» уже закрыта — повторять не нужно']);

    r = await runCli(['index', '--json', ...R]);
    const ij = parse(r.stdout);
    expect(ij.entries.map((e: any) => e.id)).toEqual(['D-2026-10-21-T001']);
    r = await runCli(['index', ...R]);
    expect(r.stdout).toBe('INDEX.md обновлён: 1 запись\n');

    r = await runCli(['pause', 'T-002', ...R]);
    expect(r.stdout).toBe('T-002 «Вторая» → в очереди\n');
    r = await runCli(['drop', 'T-002', '--reason', 'не нужно', ...R]);
    expect(r.stdout).toBe('T-002 «Вторая» → отменена\n');
    expect(readTask(root, 'T-002').body).toMatch(/\n\d\d\.\d\d\.\d{4} \d\d:\d\d — отменена: не нужно\n$/);
    r = await runCli(['accept', 'D-2026-10-21-T001', ...R]);
    expect(r.stdout).toBe('D-2026-10-21-T001 «Map с TTL внутри процесса вместо Redis»: запись отмечена — проверено тобой\n');
    r = await runCli(['accept', 'T-001', ...R]);
    expect((r.error as Error).message).toBe('«T-001» — не номер записи (нужен вид D-2026-10-21-T042)');
  }, 120_000);

  it('human output of class, draft and validate', async () => {
    const root = tmpDir('qed-cli-');
    initCachedTestRepo(root);
    const R = ['--repo', root];
    await runCli(['init', ...R]);
    commit(root, 'qed init');
    await runCli(['new', 'Схема конфига', '--no-ai', ...R]);
    await runCli(['start', 'T-001', ...R]);
    writeFile(root, 'package.json', '{}');
    let r = await runCli(['class', 'T-001', ...R]);
    expect(r.stdout).toBe('класс 1\nфайл-причина: package.json\nизменённых файлов: 1\n');
    r = await runCli(['draft', 'T-001', ...R]);
    const [file, cls] = r.stdout.trimEnd().split('\n');
    expect(fs.existsSync(file)).toBe(true);
    expect(cls).toBe('класс 1; по изменениям 1 (файлы-причины: package.json)');
    r = await runCli(['validate', 'T-001', ...R]);
    expect(r.error).toBeInstanceOf(ValidationFailure);
    for (const l of (r.error as ValidationFailure).lines) expect(l).toMatch(/^D-\d{4}-\d{2}-\d{2}-T001: \S/);
  }, 60_000);

  it('errors outside a repo are environment errors (exit 2), not validation failures', async () => {
    const r = await runCli(['class', '--repo', tmpDir('qed-norepo-')]);
    expect(r.error).toBeInstanceOf(Error);
    expect(r.error).not.toBeInstanceOf(ValidationFailure);
    expect((r.error as Error).message).toMatch(/qed init/);
  });

  it('init outside git warns without a path or anglicisms', async () => {
    const root = tmpDir('qed-plain-');
    const r = await runCli(['init', '--repo', root]);
    expect(r.error).toBeNull();
    expect(r.stderr).toBe('внимание: папка не репозиторий git — qed done не сможет делать коммиты и вливать ветки\n');
  });
});
