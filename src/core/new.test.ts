import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { ValidationFailure } from '../cli.js';
import { LIMITS, type DecisionRecord, type Task } from '../shared/schema.js';
import { PACKAGE_ROOT } from '../shared/self.js';
import { readTask, taskExists } from '../shared/store.js';
import { sectionContent } from './describe.js';
import { boardPort, describeLinks, newOutput, titleFromText } from './new.js';
import { addTask, isolateHome, makeRepo, putRecord, runCli } from './testkit.js';

const FAKE_CLAUDE = path.join(PACKAGE_ROOT, 'fixtures', 'fake-claude.mjs');
const TSX = path.join(PACKAGE_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const CLI = path.join(PACKAGE_ROOT, 'src', 'cli.ts');

const first = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';

describe('titleFromText', () => {
  const cases: Array<[string, string]> = [
    ['Кэш ответов API', 'Кэш ответов API'],
    ['\n\n  Кэш ответов API.  \nподробности', 'Кэш ответов API'],
    ['Почему падает тест?', 'Почему падает тест?'],
    // the last phrase boundary in the second half of the limit
    ['Перевести вывод CLI на русский язык: убрать англицизмы, сократить строки отказов и подсказки', 'Перевести вывод CLI на русский язык: убрать англицизмы'],
    // «? » keeps the mark
    ['Почему падает сборка на Windows при длинных путях? Разобраться и починить без костылей', 'Почему падает сборка на Windows при длинных путях?'],
    // a typed « - » is a dash too
    ['Сделать выгрузку отчётов в CSV для бухгалтерии - с фильтром по датам и по складам', 'Сделать выгрузку отчётов в CSV для бухгалтерии'],
    // «т. е.» is not a sentence end: the cut goes to the comma before it
    ['Хранить ответы внешнего API в памяти, т. е. без Redis и без отдельного процесса воркера', 'Хранить ответы внешнего API в памяти'],
    // the only boundary is in the first half → the last space within the limit
    ['Кэш: хранить ответы внешнего API в памяти процесса и сбрасывать их по вебхуку от сервиса', 'Кэш: хранить ответы внешнего API в памяти процесса и'],
    ['---', '---'],
    ['', ''],
  ];

  it.each(cases)('%j → %j', (text, want) => {
    expect(titleFromText(text)).toBe(want);
  });

  it('a line of exactly the limit stays whole; one char more is cut by the word', () => {
    const s60 = `${'ж'.repeat(30)} ${'ш'.repeat(29)}`;
    expect(s60).toHaveLength(LIMITS.titleChars);
    expect(titleFromText(s60)).toBe(s60);
    expect(titleFromText(`${s60}щ`)).toBe('ж'.repeat(30));
    // a space right after the limit keeps the whole last word
    const s61 = `${'ж'.repeat(30)} ${'ш'.repeat(29)} хвост`;
    expect(titleFromText(s61)).toBe(s60);
  });

  it('a line without spaces is cut hard, never inside a surrogate pair', () => {
    expect(titleFromText(`https://example.com/${'a'.repeat(80)}`)).toBe(`https://example.com/${'a'.repeat(40)}`);
    const emoji = `${'б'.repeat(59)}😀${'в'.repeat(10)}`;
    expect(titleFromText(emoji)).toBe('б'.repeat(59));
    expect(titleFromText(`${'б'.repeat(58)}😀${'в'.repeat(10)}`)).toBe(`${'б'.repeat(58)}😀`);
  });

  it('is always a non-empty prefix of the first line, ≤ the limit, without «…» (pickTitle in qed link relies on it)', () => {
    const texts = [
      ...cases.map(([t]) => t).filter(Boolean),
      'Слово '.repeat(30),
      'а,'.repeat(50),
      `Задача — ${'очень '.repeat(20)}длинная`,
      'Кэш ответов API — хранить   в памяти\tпроцесса, сбрасывать по вебхуку и считать промахи по ключам',
      '😀'.repeat(40),
    ];
    for (const text of texts) {
      const t = titleFromText(text);
      expect(t.length).toBeGreaterThan(0);
      expect(t.length).toBeLessThanOrEqual(LIMITS.titleChars);
      expect(first(text).startsWith(t)).toBe(true);
      expect(t).not.toMatch(/…$/);
      expect(t).not.toMatch(/[\uD800-\uDBFF]$/);
    }
  });
});

function task(o: Partial<Task> = {}): Task {
  return {
    id: 'T-005',
    title: 'Логировать промахи кэша',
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
    body: '',
    path: '',
    ...o,
  };
}

const TITLES: Record<string, string> = {
  'T-002': 'Кэш ответов API',
  'T-007': 'Импорт уведомлений',
  'T-003': 'Сброс кэша по вебхуку',
  'D-2026-10-18-T002': 'Кэш в памяти процесса',
};
const titleOf = (id: string) => TITLES[id];

describe('describeLinks / newOutput', () => {
  it('one line: dependencies → parent → related, kinds of one id joined with «и», numbers with names', () => {
    const t = task({ parent: 'T-007', depends_on: ['T-002', 'T-007'], related: ['T-003'] });
    expect(describeLinks(t, titleOf)).toBe('зависит от T-002 «Кэш ответов API»; входит в и зависит от T-007 «Импорт уведомлений»; связана с T-003 «Сброс кэша по вебхуку»');
    expect(describeLinks(task({ depends_on: ['T-099'] }), titleOf)).toBe('зависит от T-099');
    expect(describeLinks(task(), titleOf)).toBe('');
  });

  it('qed new after a link search: the card, links, contradictions with record names, tags', () => {
    const t = task({
      linked: true,
      depends_on: ['T-002'],
      tags: ['кэш', 'логи'],
      link_conflicts: [{ decision: 'D-2026-10-18-T002', reason: 'решили держать кэш в памяти → тут нужен общий' }],
    });
    expect(newOutput({ task: t, link: { ok: true, code: 0, stderr: '' } }, titleOf)).toEqual({
      lines: [
        'создана T-005 «Логировать промахи кэша»',
        'связи: зависит от T-002 «Кэш ответов API»',
        'противоречит решению D-2026-10-18-T002 «Кэш в памяти процесса»: решили держать кэш в памяти → тут нужен общий',
        'теги: кэш, логи',
      ],
      warnings: [],
    });
    expect(newOutput({ task: task({ linked: true }), link: { ok: true, code: 0, stderr: '' } }, titleOf).lines).toEqual(['создана T-005 «Логировать промахи кэша»', 'связи: нет']);
  });

  it('a contradiction carries the mark of the point it disputes, or that a record the task builds on settled it (T-177)', () => {
    const ok = { ok: true, code: 0, stderr: '' };
    const conflict = { decision: 'D-2026-10-18-T002', reason: 'кэш в памяти → тут общий', point: 'один процесс', basis: 'fact' as const, source: 'код' };
    expect(newOutput({ task: task({ linked: true, link_conflicts: [conflict] }), link: ok }, titleOf).lines[1]).toBe(
      'противоречит решению D-2026-10-18-T002 «Кэш в памяти процесса» · спорит с фактом: кэш в памяти → тут общий',
    );
    const reviser = { id: 'D-2026-10-30-T003', status: 'accepted', supersedes: [], body: '## Пересматривает\n- D-2026-10-18-T002: кэш общий\n' } as unknown as DecisionRecord;
    const t = task({ linked: true, link_conflicts: [conflict], builds_on: [{ decision: 'D-2026-10-30-T003', reason: '' }] });
    expect(newOutput({ task: t, link: ok }, titleOf, [reviser]).lines).toContain(
      'противоречит решению D-2026-10-18-T002 «Кэш в памяти процесса» · уже пересмотрено в D-2026-10-30-T003: кэш в памяти → тут общий',
    );
  });

  it('an analysis: its kind second, records it builds on after the links, then contradictions and tags', () => {
    const t = task({
      kind: 'analysis',
      linked: true,
      related: ['T-003'],
      tags: ['кэш'],
      builds_on: [
        { decision: 'D-2026-10-18-T002', reason: 'тот же кэш' },
        { decision: 'D-2026-10-20-T009', reason: '', manual: true },
      ],
      link_conflicts: [{ decision: 'D-2026-10-01-T001', reason: 'решили писать логи в файл → тут нужна база' }],
    });
    expect(newOutput({ task: t, link: { ok: true, code: 0, stderr: '' } }, titleOf).lines).toEqual([
      'создана T-005 «Логировать промахи кэша»',
      'вид: анализ',
      'связи: связана с T-003 «Сброс кэша по вебхуку»',
      'опирается на: D-2026-10-18-T002 «Кэш в памяти процесса», D-2026-10-20-T009',
      'противоречит решению D-2026-10-01-T001: решили писать логи в файл → тут нужна база',
      'теги: кэш',
    ]);
    // an implementation shows no kind line, chosen by hand or not
    expect(newOutput({ task: task({ kind_manual: true }), link: null }, titleOf).lines).not.toContain('вид: реализация');
    expect(newOutput({ task: task({ kind_manual: true }), link: null }, titleOf).lines[1]).toBe('поиск связей: не запускался (флаг --no-ai)');
  });

  it('«связи: нет» only when the search found nothing at all — a record the task builds on or contradicts is a link too', () => {
    const ok = { ok: true, code: 0, stderr: '' };
    expect(newOutput({ task: task({ linked: true, builds_on: [{ decision: 'D-2026-10-18-T002', reason: 'тот же кэш' }] }), link: ok }, titleOf).lines).toEqual([
      'создана T-005 «Логировать промахи кэша»',
      'опирается на: D-2026-10-18-T002 «Кэш в памяти процесса»',
    ]);
    expect(newOutput({ task: task({ linked: true, link_conflicts: [{ decision: 'D-2026-10-18-T002', reason: '' }] }), link: ok }, titleOf).lines).toEqual([
      'создана T-005 «Логировать промахи кэша»',
      'противоречит решению D-2026-10-18-T002 «Кэш в памяти процесса»',
    ]);
  });

  it('without a search «связей нет» is not claimed; a failed search is a warning with the reason and the retry', () => {
    expect(newOutput({ task: task(), link: null }, titleOf)).toEqual({
      lines: ['создана T-005 «Логировать промахи кэша»', 'поиск связей: не запускался (флаг --no-ai)'],
      warnings: [],
    });
    const failed = newOutput({ task: task({ depends_on: ['T-002'] }), link: { ok: false, code: 1, stderr: '\nClaude не ответил за 240 с\nвторая строка' } }, titleOf);
    expect(failed.lines).toEqual(['создана T-005 «Логировать промахи кэша»', 'связи: зависит от T-002 «Кэш ответов API»']);
    expect(failed.warnings).toEqual(['связи не определены: Claude не ответил за 240 с (повторить — qed link T-005)']);
    expect(newOutput({ task: task(), link: { ok: false, code: -1, stderr: '' } }, titleOf).warnings).toEqual([
      'связи не определены: поиск связей прерван (повторить — qed link T-005)',
    ]);
    expect(newOutput({ task: task(), link: { ok: false, code: 3, stderr: '' } }, titleOf).warnings).toEqual(['связи не определены: код выхода 3 (повторить — qed link T-005)']);
  });

  it('the board took the search: one line about it instead of links found here; refused records lead the warnings', () => {
    const out = newOutput({ task: task({ related: ['T-003'] }), link: null, board: 'ищу связи…', warnings: ['связь с записью не записана: D-1 — черновик'] }, titleOf);
    expect(out).toEqual({
      lines: ['создана T-005 «Логировать промахи кэша»', 'связи: связана с T-003 «Сброс кэша по вебхуку»', 'поиск связей идёт на доске: название, вид и связи появятся на карточке'],
      warnings: ['связь с записью не записана: D-1 — черновик'],
    });
  });
});

describe('qed new for Claude: text from stdin, criteria, records it builds on, the link search on the board', () => {
  let restore: () => void;
  beforeAll(() => {
    restore = isolateHome();
  });
  afterAll(() => restore());

  /** Sets env keys for the body, puts the old values back after it. */
  async function withEnv<T>(vars: Record<string, string | undefined>, body: () => Promise<T>): Promise<T> {
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    const put = (o: Record<string, string | undefined>) => {
      for (const [k, v] of Object.entries(o)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
    put(vars);
    try {
      return await body();
    } finally {
      put(saved);
    }
  }

  it('boardPort: a port from env QED_PORT, anything else — none', () => {
    expect(boardPort('4242')).toBe(4242);
    for (const v of [undefined, '', '0', '-1', '65536', '42.5', 'abc']) expect(boardPort(v)).toBeNull();
  });

  it('--criteria and --related at creation; a header, an open code block, empty criteria, text and --stdin at once are refused before any card', async () => {
    const root = makeRepo({ git: false });
    addTask(root, 'Анализ хранения');
    const R = ['--repo', root];
    let r = await runCli([
      'new',
      'Сделать кэш по выводам анализа\nХранить ответы сутки.',
      '--related',
      'T-001',
      '--kind',
      'task',
      '--criteria',
      'кэш отвечает за 5 мс; npm test зелёный',
      '--no-ai',
      ...R,
    ]);
    expect(r.error).toBeNull();
    expect(r.stdout).toBe('создана T-002 «Сделать кэш по выводам анализа»\nсвязи: связана с T-001 «Анализ хранения»\nпоиск связей: не запускался (флаг --no-ai)\n');
    const t = readTask(root, 'T-002');
    expect(t).toMatchObject({ related: ['T-001'], kind_manual: true, linked: false });
    expect(t.kind).toBeUndefined();
    expect(sectionContent(t.body, 'Задача')).toEqual(['Сделать кэш по выводам анализа', 'Хранить ответы сутки.']);
    expect(sectionContent(t.body, 'Критерии готовности')).toEqual(['- [ ] кэш отвечает за 5 мс', '- [ ] npm test зелёный']);

    r = await runCli(['new', 'Заголовок\n## Раздел', '--no-ai', ...R]);
    expect((r.error as ValidationFailure).lines).toEqual(['строка «## Раздел»: заголовок уровня 1–2 разобьёт карточку на секции — используй ### или список']);
    r = await runCli(['new', 'Код\n```\nx', '--no-ai', ...R]);
    expect((r.error as ValidationFailure).lines).toEqual(['незакрытый блок кода ``` — закрой его']);
    r = await runCli(['new', 'Пустые критерии', '--criteria', ' ; ', '--no-ai', ...R]);
    expect((r.error as ValidationFailure).lines).toEqual(['критерии пустые (ожидалось --criteria "a; b; c")']);
    r = await runCli(['new', 'Текст', '--stdin', '--no-ai', ...R]);
    expect((r.error as ValidationFailure).lines).toEqual(['укажи одно: текст задачи или --stdin']);
    expect(taskExists(root, 'T-003')).toBe(false);
  });

  it('--builds-on: a standing record is bound before the search (as qed use); a draft — a warning, the card stays; a bad number — refused before any card', async () => {
    const root = makeRepo({ git: false });
    addTask(root, 'Анализ');
    putRecord(root, { id: 'D-2026-10-23-T001', task: 'T-001', title: 'Кэш по ключу запроса' });
    putRecord(root, { id: 'D-2026-10-23-T009', task: 'T-009', title: 'Черновик чужой задачи', status: 'draft' });
    const R = ['--repo', root];
    let r = await runCli(['new', 'Реализовать кэш', '--builds-on', 'D-2026-10-23-T001', '--no-ai', ...R]);
    expect(r.error).toBeNull();
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe('создана T-002 «Реализовать кэш»\nопирается на: D-2026-10-23-T001 «Кэш по ключу запроса»\nпоиск связей: не запускался (флаг --no-ai)\n');
    const t = readTask(root, 'T-002');
    expect(t.builds_on).toEqual([{ decision: 'D-2026-10-23-T001', reason: '', manual: true }]);
    expect(sectionContent(t.body, 'Связи')).toEqual(['- опирается на D-2026-10-23-T001 «Кэш по ключу запроса»']);

    r = await runCli(['new', 'Ещё одна', '--builds-on', 'D-2026-10-23-T009', '--no-ai', ...R]);
    expect(r.error).toBeNull();
    expect(r.stdout).toMatch(/^создана T-003 «Ещё одна»\n/);
    expect(r.stderr).toMatch(/^связь с записью не записана: D-2026-10-23-T009 «Черновик чужой задачи» — черновик/);
    expect(readTask(root, 'T-003').builds_on).toBeUndefined();

    r = await runCli(['new', 'Третья', '--builds-on', 'D-1,T-001', '--no-ai', ...R]);
    expect((r.error as ValidationFailure).lines).toEqual([
      'опирается на: «D-1» — не номер записи вида D-2026-10-21-T042 (флаг --builds-on)',
      'опирается на: «T-001» — не номер записи вида D-2026-10-21-T042 (флаг --builds-on)',
    ]);
    expect(taskExists(root, 'T-004')).toBe(false);
  }, 60_000);

  it('from a session of the board the link search goes to the board server, as for a task typed there; otherwise it runs here', async () => {
    const root = makeRepo({ git: false });
    const R = ['--repo', root];
    const got: Array<{ method: string; url: string; body: string }> = [];
    let current: string | null = root;
    let linkStatus = 200;
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString('utf8')));
      req.on('end', () => {
        got.push({ method: req.method ?? '', url: req.url ?? '', body });
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/repos') {
          res.end(JSON.stringify({ recent: [], current }));
          return;
        }
        res.statusCode = linkStatus;
        res.end(JSON.stringify(linkStatus === 200 ? { task: {}, messages: ['ищу связи…'] } : { error: 'отказ' }));
      });
    });
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
    const port = String((srv.address() as AddressInfo).port);
    // the search here, when it runs, fails at once (fake claude): its warning shows that it ran
    await withEnv({ QED_PORT: port, QED_CLAUDE_BIN: FAKE_CLAUDE, QED_FAKE_FAIL: '1' }, async () => {
      try {
        let r = await runCli(['new', 'Задача из сессии', ...R]);
        expect(r.error).toBeNull();
        expect(r.stdout).toBe('создана T-001 «Задача из сессии»\nпоиск связей идёт на доске: название, вид и связи появятся на карточке\n');
        expect(r.stderr).toBe('');
        expect(got.map((g) => `${g.method} ${g.url}`)).toEqual(['GET /api/repos', 'POST /api/tasks/T-001/link']);
        expect(JSON.parse(got[1].body)).toEqual({ repo: root });
        expect(readTask(root, 'T-001').linked).toBe(false);

        // another project open on the board: it is not asked to search, the search runs here
        got.length = 0;
        current = path.join(root, 'другой-проект');
        r = await runCli(['new', 'Вторая', ...R]);
        expect(got.map((g) => g.url)).toEqual(['/api/repos']);
        expect(r.stderr).toMatch(/^связи не определены: .+ \(повторить — qed link T-002\)\n$/);

        // the board refuses the search → here
        got.length = 0;
        current = root;
        linkStatus = 409;
        r = await runCli(['new', 'Третья', ...R]);
        expect(got.map((g) => g.url)).toEqual(['/api/repos', '/api/tasks/T-003/link']);
        expect(r.stderr).toMatch(/^связи не определены: .+ \(повторить — qed link T-003\)\n$/);

        // --no-ai: no search anywhere, the board is not asked
        got.length = 0;
        r = await runCli(['new', 'Четвёртая', '--no-ai', ...R]);
        expect(r.error).toBeNull();
        expect(got).toEqual([]);
      } finally {
        await new Promise<void>((ok) => srv.close(() => ok()));
      }
      // nobody on the port any more: the search runs here at once
      const t0 = Date.now();
      const r = await runCli(['new', 'Пятая', ...R]);
      expect(r.stderr).toMatch(/^связи не определены: .+ \(повторить — qed link T-005\)\n$/);
      expect(Date.now() - t0).toBeLessThan(20_000);
    });
  }, 90_000);

  it('--stdin through a real process: cyrillic, quotes, CRLF; empty stdin is refused', () => {
    const root = makeRepo({ git: false });
    const run = (args: string[], input: string) =>
      spawnSync(process.execPath, [TSX, CLI, ...args, '--repo', root], { input, encoding: 'utf8', windowsHide: true, timeout: 60_000, env: { ...process.env, QED_PORT: '' } });
    let p = run(['new', '--stdin', '--no-ai', '--criteria', 'кириллица; ещё один'], 'Задача с «ёлочками» и "кавычками"\r\nвторая строка — $HOME и `код`\r\n');
    expect(p.stderr).toBe('');
    expect(p.status).toBe(0);
    expect(p.stdout).toBe('создана T-001 «Задача с «ёлочками» и "кавычками"»\nпоиск связей: не запускался (флаг --no-ai)\n');
    const t = readTask(root, 'T-001');
    expect(sectionContent(t.body, 'Задача')).toEqual(['Задача с «ёлочками» и "кавычками"', 'вторая строка — $HOME и `код`']);
    expect(sectionContent(t.body, 'Критерии готовности')).toEqual(['- [ ] кириллица', '- [ ] ещё один']);
    p = run(['new', '--stdin', '--no-ai'], '');
    expect(p.status).toBe(1);
    expect(p.stderr).toBe('текст задачи пустой — напиши, что нужно сделать\n');
  }, 90_000);

  it('several `qed new` at once take different numbers: none overwrites another card', async () => {
    const root = makeRepo({ git: false });
    const names = ['Первая', 'Вторая', 'Третья', 'Четвёртая'];
    const runs = names.map(
      (name) =>
        new Promise<number>((ok) => {
          const p = spawn(process.execPath, [TSX, CLI, 'new', name, '--no-ai', '--repo', root], { windowsHide: true, env: { ...process.env, QED_PORT: '' } });
          p.on('exit', (code) => ok(code ?? -1));
        }),
    );
    expect(await Promise.all(runs)).toEqual([0, 0, 0, 0]);
    const files = fs.readdirSync(path.join(root, '.qed', 'tasks')).filter((f) => f.endsWith('.md'));
    expect(files.sort()).toEqual(['T-001.md', 'T-002.md', 'T-003.md', 'T-004.md']);
    expect(files.map((f) => readTask(root, f.slice(0, -3)).title).sort()).toEqual([...names].sort());
    expect(fs.readdirSync(path.join(root, '.qed', 'tasks')).filter((f) => f.includes('.tmp-'))).toEqual([]);
  }, 90_000);
});
