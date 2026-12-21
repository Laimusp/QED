import { afterAll, beforeAll, describe as suite, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../cli.js';
import { PACKAGE_ROOT } from '../shared/self.js';
import { readTask, taskPath, writeTask } from '../shared/store.js';
import { plural, sectionSpan } from './common.js';
import { countCriteria, describe, note, noteStamp, sectionContent, setSection, splitCriteria, textProblems } from './describe.js';
import { addTask, isolateHome, makeRepo, read, runCli } from './testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

const TEMPLATE = '## Задача\nКэш\n\n## Связи\n- parent T-001\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n';

const failure = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ValidationFailure) return e.lines;
    throw e;
  }
  throw new Error('ожидался ValidationFailure');
};

suite('sections (pure)', () => {
  it('sectionSpan: case-insensitive, fence-aware, exclusive end', () => {
    const lines = ['## Задача', 'x', '```', '## не заголовок', '```', '', '## заметки', 'n', ''];
    expect(sectionSpan(lines, 'Задача')).toEqual({ start: 0, end: 6 });
    expect(sectionSpan(lines, 'Заметки')).toEqual({ start: 6, end: 9 });
    expect(sectionSpan(lines, 'Связи')).toBeNull();
  });

  it('setSection replaces in place and keeps the neighbours byte-for-byte', () => {
    expect(setSection(TEMPLATE, 'Задача', ['Новый', 'текст'], 'top')).toBe('## Задача\nНовый\nтекст\n\n## Связи\n- parent T-001\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n');
    expect(setSection(TEMPLATE, 'Критерии готовности', ['- [ ] a', '- [ ] b'], { before: 'Заметки' })).toBe(
      '## Задача\nКэш\n\n## Связи\n- parent T-001\n\n## Критерии готовности\n- [ ] a\n- [ ] b\n\n## Заметки\n',
    );
    // last section, CRLF input → LF output
    expect(setSection('## Задача\r\nx\r\n\r\n## Заметки\r\nold\r\n', 'Заметки', ['new'], 'end')).toBe('## Задача\nx\n\n## Заметки\nnew\n');
  });

  it('setSection creates a missing section at top / before another / at end / in an empty body', () => {
    expect(setSection('## Связи\n\n## Заметки\n', 'Задача', ['t'], 'top')).toBe('## Задача\nt\n\n## Связи\n\n## Заметки\n');
    expect(setSection('## Задача\nx\n\n## Заметки\nn\n', 'Критерии готовности', ['- [ ] a'], { before: 'Заметки' })).toBe('## Задача\nx\n\n## Критерии готовности\n- [ ] a\n\n## Заметки\nn\n');
    expect(setSection('## Задача\nx\n', 'Критерии готовности', ['- [ ] a'], { before: 'Заметки' })).toBe('## Задача\nx\n\n## Критерии готовности\n- [ ] a\n');
    expect(setSection('## Задача\nx', 'Заметки', ['n'], 'end')).toBe('## Задача\nx\n\n## Заметки\nn\n');
    expect(setSection('', 'Задача', ['t'], 'top')).toBe('## Задача\nt\n');
  });

  it('a `## ` line inside a code fence belongs to the section', () => {
    const body = '## Задача\nx\n```\n## not a header\n```\n\n## Заметки\n';
    expect(sectionContent(body, 'Задача')).toEqual(['x', '```', '## not a header', '```']);
    expect(setSection(body, 'Задача', ['y'], 'top')).toBe('## Задача\ny\n\n## Заметки\n');
    expect(sectionContent(body, 'Связи')).toBeNull();
  });

  it('textProblems, splitCriteria, countCriteria, plural', () => {
    expect(textProblems('абзац\n### подзаголовок ок\n- список')).toEqual([]);
    expect(textProblems('a\n## b')).toEqual(['строка «## b»: заголовок уровня 1–2 разобьёт карточку на секции — используй ### или список']);
    expect(textProblems('a\n```\n## внутри ок\n```')).toEqual([]);
    expect(textProblems('a\n```\ncode')).toEqual(['незакрытый блок кода ``` — закрой его']);
    expect(splitCriteria('a; - [ ] b ;\n* c\n[x] d;;')).toEqual(['a', 'b', 'c', 'd']);
    expect(splitCriteria(' ; ')).toEqual([]);
    expect(countCriteria(['- [ ] a', '- [x] b', '- [ ] ', 'текст', ''])).toBe(2);
    expect(plural(1, 'строка', 'строки', 'строк')).toBe('1 строка');
    expect(plural(2, 'критерий', 'критерия', 'критериев')).toBe('2 критерия');
    expect(plural(5, 'строка', 'строки', 'строк')).toBe('5 строк');
    expect(plural(11, 'строка', 'строки', 'строк')).toBe('11 строк');
    expect(plural(21, 'критерий', 'критерия', 'критериев')).toBe('21 критерий');
  });
});

suite('describe()', () => {
  it('replaces «Задача» and criteria, keeps frontmatter and other sections, bumps updated', () => {
    const root = makeRepo({ git: false });
    const t0 = addTask(root, 'Кэш ответов API', { tags: ['cache'] });
    writeTask(root, { ...t0, updated: '2000-01-01T00:00:00+03:00' }, { touch: false });
    const r = describe(root, 'T-001', { text: 'Нужен кэш.\r\nTTL 60 с.\r\n', criteria: ['тест зелёный', 'TTL в конфиге'] });
    expect(r.lines).toBe(2);
    expect(r.criteria).toBe(2);
    const t = readTask(root, 'T-001');
    expect(t.body).toBe('## Задача\nНужен кэш.\nTTL 60 с.\n\n## Связи\n\n## Критерии готовности\n- [ ] тест зелёный\n- [ ] TTL в конфиге\n\n## Заметки\n');
    expect(t).toMatchObject({ title: 'Кэш ответов API', status: 'backlog', tags: ['cache'], created: t0.created });
    expect(t.updated).not.toBe('2000-01-01T00:00:00+03:00');
    // replace again: idempotent
    describe(root, 'T-001', { text: 'Нужен кэш.\nTTL 60 с.', criteria: ['тест зелёный', 'TTL в конфиге'] });
    expect(readTask(root, 'T-001').body).toBe(t.body);
  });

  it('--append adds a paragraph and items; the template placeholder «- [ ] » is dropped', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'A');
    let r = describe(root, 'T-001', { criteria: ['a'], append: true });
    expect(r.criteria).toBe(1);
    expect(sectionContent(readTask(root, 'T-001').body, 'Критерии готовности')).toEqual(['- [ ] a']);
    expect(sectionContent(readTask(root, 'T-001').body, 'Задача')).toEqual(['A']);
    r = describe(root, 'T-001', { text: 'Ещё: лимит 100.', criteria: ['b'], append: true });
    expect(r).toMatchObject({ lines: 2, criteria: 2 });
    expect(readTask(root, 'T-001').body).toBe('## Задача\nA\n\nЕщё: лимит 100.\n\n## Связи\n\n## Критерии готовности\n- [ ] a\n- [ ] b\n\n## Заметки\n');
  });

  it('works on a doing card, on a CRLF card and when sections are missing', () => {
    const root = makeRepo({ git: false });
    const t = addTask(root, 'B');
    writeTask(root, { ...t, status: 'doing', body: '## Задача\nB\n\n## Заметки\nстарое\n' });
    const file = taskPath(root, 'T-001');
    fs.writeFileSync(file, read(file).replace(/\n/g, '\r\n'), 'utf8');
    describe(root, 'T-001', { text: 'Описание', criteria: ['c'] });
    const saved = read(file);
    expect(saved).not.toContain('\r');
    expect(saved.endsWith('## Задача\nОписание\n\n## Критерии готовности\n- [ ] c\n\n## Заметки\nстарое\n')).toBe(true);
    expect(readTask(root, 'T-001').status).toBe('doing');
  });

  it('refuses: done/dropped, empty text, empty criteria, nothing to write, headers, open fence', () => {
    const root = makeRepo({ git: false });
    const t = addTask(root, 'C');
    expect(failure(() => describe(root, 'T-001', { text: '   \n' }))).toEqual(['текст описания пустой']);
    expect(failure(() => describe(root, 'T-001', { criteria: [] }))).toEqual(['критерии пустые (ожидалось --criteria "a; b; c")']);
    expect(failure(() => describe(root, 'T-001', {}))[0]).toMatch(/^нечего записывать/);
    expect(failure(() => describe(root, 'T-001', { text: 'a\n# H' }))[0]).toMatch(/заголовок уровня 1–2/);
    expect(failure(() => describe(root, 'T-001', { text: 'a\n```' }))).toEqual(['незакрытый блок кода ``` — закрой его']);
    expect(failure(() => describe(root, 'T-001', { criteria: ['## x'] }))[0]).toMatch(/не начинай с заголовка/);
    const before = read(taskPath(root, 'T-001'));
    writeTask(root, { ...t, status: 'done' }, { touch: false });
    expect(failure(() => describe(root, 'T-001', { text: 'x' }))).toEqual(['T-001 «C» готова — карточку можно менять, только пока задача в очереди или в работе']);
    writeTask(root, { ...t, status: 'dropped' }, { touch: false });
    expect(failure(() => note(root, 'T-001', 'x'))).toEqual(['T-001 «C» отменена — карточку можно менять, только пока задача в очереди или в работе']);
    writeTask(root, t, { touch: false });
    expect(read(taskPath(root, 'T-001'))).toBe(before);
  });
});

suite('note()', () => {
  it('appends a stamped paragraph to «Заметки», multi-line kept, refuses empty', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'D');
    const now = new Date(2026, 9, 21, 14, 5);
    expect(noteStamp(now)).toBe('21.10.2026 14:05');
    const r = note(root, 'T-001', 'Договорились: без Redis.', { now });
    expect(r.note).toBe('21.10.2026 14:05 — Договорились: без Redis.');
    expect(r.lines).toBe(1);
    note(root, 'T-001', 'Факт 1\r\nФакт 2\r\n', { now });
    expect(readTask(root, 'T-001').body).toBe('## Задача\nD\n\n## Связи\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n21.10.2026 14:05 — Договорились: без Redis.\n21.10.2026 14:05 — Факт 1\nФакт 2\n');
    expect(failure(() => note(root, 'T-001', ' '))).toEqual(['текст заметки пустой']);
    expect(failure(() => note(root, 'T-001', '## x'))[0]).toMatch(/заголовок уровня 1–2/);
  });
});

suite('CLI', () => {
  it('describe/note via --text: one line per fact, --json only JSON, refusals', async () => {
    const root = makeRepo({ git: false });
    addTask(root, 'E');
    const R = ['--repo', root];
    let r = await runCli(['describe', 'T-001', '--text', 'Текст', '--criteria', 'a; b', ...R]);
    expect(r.error).toBeNull();
    expect(r.stdout).toBe('T-001: описание записано (1 строка, 2 критерия)\n');
    r = await runCli(['describe', 'T-001', '--criteria', 'c', '--append', '--json', ...R]);
    expect(r.error).toBeNull();
    const j = JSON.parse(r.stdout);
    expect(j).toMatchObject({ lines: 1, criteria: 3, task: { id: 'T-001' } });
    r = await runCli(['describe', 'T-001', '--text', 'x', '--stdin', ...R]);
    expect((r.error as ValidationFailure).lines).toEqual(['укажи одно: --text или --stdin']);
    r = await runCli(['describe', 'T-001', ...R]);
    expect((r.error as ValidationFailure).lines[0]).toMatch(/^нечего записывать/);
    r = await runCli(['describe', 'T-001', '--text', '', '--json', ...R]);
    expect(r.error).toBeInstanceOf(ValidationFailure);
    expect(JSON.parse(r.stdout)).toEqual({ ok: false, violations: ['текст описания пустой'] });
    r = await runCli(['describe', 'T-999', '--text', 'x', ...R]);
    expect(r.error).not.toBeInstanceOf(ValidationFailure);
    expect((r.error as Error).message).toMatch(/задача T-999 не найдена/);
    r = await runCli(['describe', 'T-9', '--text', 'x', ...R]);
    expect(r.error).not.toBeInstanceOf(ValidationFailure);
    expect((r.error as Error).message).toBe('«T-9» — не номер задачи (нужен вид T-042)');
    r = await runCli(['note', 'T-001', '--text', 'заметка', ...R]);
    expect(r.stdout).toBe('T-001: заметка записана (1 строка)\n');
    r = await runCli(['note', 'T-001', ...R]);
    expect((r.error as ValidationFailure).lines).toEqual(['нечего записывать: укажи --text или --stdin']);
    const body = readTask(root, 'T-001').body;
    expect(body).toMatch(/## Задача\nТекст\n\n## Связи\n\n## Критерии готовности\n- \[ \] a\n- \[ \] b\n- \[ \] c\n\n## Заметки\n\d\d\.\d\d\.\d{4} \d\d:\d\d — заметка\n$/);
  });

  it('--stdin through a real process: cyrillic, quotes, CRLF, empty stdin', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'F');
    const tsx = path.join(PACKAGE_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const cli = path.join(PACKAGE_ROOT, 'src', 'cli.ts');
    const run = (args: string[], input: string) =>
      spawnSync(process.execPath, [tsx, cli, ...args, '--repo', root], { input, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    const text = 'Описание с «ёлочками» и "двойными" кавычками.\r\nВторая строка — тире, $HOME и `бэктики`.\r\n\r\nТретий абзац: 100 % готовности.\r\n';
    let p = run(['describe', 'T-001', '--stdin', '--criteria', 'кириллица; ещё один'], text);
    expect(p.stderr).toBe('');
    expect(p.status).toBe(0);
    expect(p.stdout).toBe('T-001: описание записано (3 строки, 2 критерия)\n');
    expect(sectionContent(readTask(root, 'T-001').body, 'Задача')).toEqual([
      'Описание с «ёлочками» и "двойными" кавычками.',
      'Вторая строка — тире, $HOME и `бэктики`.',
      '',
      'Третий абзац: 100 % готовности.',
    ]);
    p = run(['note', 'T-001', '--stdin'], 'Заметка из stdin\n');
    expect(p.status).toBe(0);
    expect(p.stdout).toMatch(/^T-001: заметка записана \(1 строка\)\n$/);
    expect(readTask(root, 'T-001').body).toMatch(/— Заметка из stdin\n$/);
    p = run(['describe', 'T-001', '--stdin'], '');
    expect(p.status).toBe(1);
    expect(p.stderr).toBe('текст описания пустой\n');
  }, 90_000);
});
