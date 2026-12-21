import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure, buildProgram } from '../cli.js';
import { claimsDone, type Task } from '../shared/schema.js';
import { readTask, textSha, writeTask } from '../shared/store.js';
import { sectionText } from './common.js';
import { editTask, editedCard, taskTextOf, withTaskText } from './edit.js';
import { FAKE_CLAUDE, HERE, fixtureRepo, makeRecord, taskWorktree, tmpDir } from './_helpers.test.js';

const SAVED: Record<string, string | undefined> = {};
const KEYS = ['QED_CLAUDE_BIN', 'QED_FAKE_OUTPUT', 'QED_FAKE_FAIL', 'QED_FAKE_LOG', 'QED_HOME'];
beforeAll(() => {
  for (const k of KEYS) SAVED[k] = process.env[k];
  process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
  // the board's settings of this machine (~/.qed/settings.json) must not choose the model of these runs
  process.env.QED_HOME = tmpDir('qed-home-');
});
afterAll(() => {
  for (const k of KEYS) {
    if (SAVED[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED[k];
  }
});

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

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

/** A link answer for the fake claude (`QED_FAKE_OUTPUT`). */
function fakeOutput(obj: Record<string, unknown>): string {
  const f = path.join(tmpDir('qed-edit-'), 'response.json');
  fs.writeFileSync(f, JSON.stringify({ title: '', kind: 'task', parent: null, depends_on: [], related: [], tags: [], reasons: {}, conflicts: [], builds_on: [], ...obj }), 'utf8');
  return f;
}

const A = 'D-2026-10-20-T001';
const MANUAL = 'D-2026-10-15-T001';
/** `taskRef` cuts a long title of the record */
const MANUAL_LINE = `- опирается на ${MANUAL} «Markdown-файл на сущность с YAML frontmatter…» — выбрали вручную`;
const HAND_LINE = '- см. обсуждение в чате';
const OLD_TEXT = 'Когда внешний сервис шлёт вебхук об изменении, сбрасывать кэш по ключу, а не ждать 60 секунд.';
const NEW_TEXT = 'Сбрасывать кэш по событию из очереди\n\nВебхук больше не нужен: события приходят из очереди сообщений.';
const NEW_TITLE = 'Сбрасывать кэш по событию из очереди';

/**
 * The fixture repo with T-003 as a finished link search left it: the AI's title, kind, links, tags, reasons, a
 * contradiction, an analysis it builds on, plus a record a person added by hand and a line written by hand in «Связи».
 */
function linkedRepo(): string {
  const root = fixtureRepo();
  makeRecord(root, { id: A, task: 'T-001', class: 1, title: 'Формат хранения — markdown', files: ['.qed/analysis/T-001.md'] });
  const t = readTask(root, 'T-003');
  writeTask(root, {
    ...t,
    title: 'Сброс кэша по вебхуку',
    kind: 'analysis',
    tags: ['кэш', 'вебхук'],
    link_reasons: { 'T-002': 'тот же кэш → сначала он', 'T-001': 'то же хранилище → вместе' },
    link_conflicts: [{ decision: 'D-2026-10-18-T002', reason: 'кэш в памяти → вебхук его не сбросит' }],
    builds_on: [
      { decision: A, reason: 'формат уже выбран' },
      { decision: MANUAL, reason: 'выбрали вручную', manual: true },
    ],
    linked: true,
    body: [
      '## Задача',
      OLD_TEXT,
      '',
      '## Связи',
      '- противоречит решению D-2026-10-18-T002 «Map с TTL внутри процесса вместо Redis» — кэш в памяти → вебхук его не сбросит',
      `- опирается на ${A} «Формат хранения — markdown» — формат уже выбран`,
      MANUAL_LINE,
      '- входит в и зависит от T-002 «Кэш ответов API» — тот же кэш → сначала он',
      '- связана с T-001 «Хранилище задач и решений в репо» — то же хранилище → вместе',
      HAND_LINE,
      '',
      '## Критерии готовности',
      '- [ ] вебхук сбрасывает ключ',
      '',
      '## Заметки',
      '20.10.2026 15:00 — заметка',
      '',
    ].join('\n'),
  });
  return root;
}

describe('qed edit', () => {
  it('new text → the title from its first line, the found links dropped, a first link search over it; the person’s choices stay', async () => {
    const root = linkedRepo();
    const log = path.join(tmpDir('qed-edit-'), 'calls.jsonl');
    const answer = fakeOutput({
      title: 'Сброс кэша по событиям очереди',
      kind: 'task',
      related: ['T-001'],
      tags: ['очередь', 'кэш'],
      reasons: { 'T-001': 'ключи в том же хранилище → проверять вместе' },
      builds_on: [{ decision: A, reason: 'формат хранения уже выбран' }],
    });
    const r = await withEnv({ QED_FAKE_OUTPUT: answer, QED_FAKE_LOG: log }, () => cli(['--repo', root, 'edit', 'T-003', NEW_TEXT]));
    expect(r).toMatchObject({ code: 0, err: '' });
    const ref = 'T-003 «Сброс кэша по событиям очереди»';
    expect(r.out.split('\n')).toEqual([
      `${ref}: текст изменён`,
      `${ref}: связи записаны`,
      MANUAL_LINE,
      `- опирается на ${A} «Формат хранения — markdown» — формат хранения уже выбран`,
      '- связана с T-001 «Хранилище задач и решений в репо» — ключи в том же хранилище → проверять вместе',
      'теги: очередь, кэш',
      '',
    ]);
    expect(claimsDone(r.out)).toBe(false);

    // the search saw the new text, its derived title and no old links — the card was reset before it ran
    const prompt = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop()!).stdin as string;
    // the prompt carries the non-empty lines of «Задача»
    expect(prompt).toContain(`Название: ${NEW_TITLE}\nТекст:\n${NEW_TEXT.replace('\n\n', '\n')}\n`);
    expect(prompt).toContain(`Сейчас у задачи: теги: —; входит в: —; зависит от: —; связана с: —; опирается на: ${MANUAL}`);
    // the kind the search gave the old text went with it: the new text is judged as a new task's
    expect(prompt).toContain('Вид сейчас: реализация\n');
    expect(prompt).not.toContain(OLD_TEXT);

    const t = readTask(root, 'T-003');
    expect(t).toMatchObject({ title: 'Сброс кэша по событиям очереди', status: 'backlog', linked: true, parent: null, depends_on: [], related: ['T-001'], tags: ['очередь', 'кэш'] });
    expect(t.kind).toBeUndefined(); // the AI's kind: the old one was not chosen by hand
    expect(t.link_reasons).toEqual({ 'T-001': 'ключи в том же хранилище → проверять вместе' });
    expect(t.link_conflicts).toBeUndefined();
    // a first search keeps every entry the card has — after the reset only the person's — and adds the answer's
    expect(t.builds_on).toEqual([
      { decision: MANUAL, reason: 'выбрали вручную', manual: true },
      { decision: A, reason: 'формат хранения уже выбран' },
    ]);
    expect(sectionText(t.body, 'Задача')).toBe(NEW_TEXT);
    expect(sectionText(t.body, 'Связи')).toBe(
      [
        MANUAL_LINE,
        `- опирается на ${A} «Формат хранения — markdown» — формат хранения уже выбран`,
        '- связана с T-001 «Хранилище задач и решений в репо» — ключи в том же хранилище → проверять вместе',
        HAND_LINE,
      ].join('\n'),
    );
    expect(t.body).toContain('## Критерии готовности\n- [ ] вебхук сбрасывает ключ\n\n## Заметки\n20.10.2026 15:00 — заметка\n');
  });

  it('--no-ai --json: the card reset and nothing asked; text after «--» may start with a dash', async () => {
    const root = linkedRepo();
    const log = path.join(tmpDir('qed-edit-'), 'calls.jsonl');
    const text = '- дописать: сброс по очереди\nвторая строка';
    const r = await withEnv({ QED_FAKE_LOG: log }, () => cli(['--repo', root, 'edit', 'T-003', '--no-ai', '--json', '--', text]));
    expect(r).toMatchObject({ code: 0, err: '' });
    const j = JSON.parse(r.out) as { ok: boolean; task: Task; link: unknown };
    expect(j.ok).toBe(true);
    expect(j.link).toBeNull();
    expect(j.task).toMatchObject({ id: 'T-003', title: '- дописать: сброс по очереди', linked: false, parent: null, depends_on: [], related: [], tags: [] });
    expect(j.task.kind).toBeUndefined();
    expect(fs.existsSync(log)).toBe(false);

    const t = readTask(root, 'T-003');
    expect(t.builds_on).toEqual([{ decision: MANUAL, reason: 'выбрали вручную', manual: true }]);
    expect(sectionText(t.body, 'Задача')).toBe(text);
    expect(sectionText(t.body, 'Связи')).toBe([MANUAL_LINE, HAND_LINE].join('\n'));
    const file = fs.readFileSync(t.path, 'utf8');
    expect(file).not.toContain('link_reasons');
    expect(file).not.toContain('link_conflicts');
    expect(file).toContain('linked: false');
  });

  it('the human output of --no-ai names the edited card and that no search ran', async () => {
    const root = linkedRepo();
    const r = await cli(['--repo', root, 'edit', 'T-003', '--no-ai', NEW_TEXT]);
    expect(r.out).toBe(`T-003 «${NEW_TITLE}»: текст изменён\nпоиск связей: не запускался (флаг --no-ai)\n`);
  });

  it('a failed search keeps the new text: exit 0, `linked: false`, a warning with the way to repeat it', async () => {
    const root = linkedRepo();
    const r = await withEnv({ QED_FAKE_FAIL: '1' }, () => cli(['--repo', root, 'edit', 'T-003', NEW_TEXT]));
    expect(r.code).toBe(0);
    expect(r.out).toBe(`T-003 «${NEW_TITLE}»: текст изменён\n`);
    expect(r.err).toMatch(/^связи не определены: поиск связей для T-003 «.+»: .+ \(повторить — qed link T-003\)\n$/);
    const t = readTask(root, 'T-003');
    expect(t).toMatchObject({ title: NEW_TITLE, linked: false, related: [], tags: [] });
    expect(sectionText(t.body, 'Задача')).toBe(NEW_TEXT);
  });

  it('a kind chosen by hand stays; an empty AI title keeps the one from the first line', async () => {
    const root = linkedRepo();
    writeTask(root, { ...readTask(root, 'T-003'), kind: 'analysis', kind_manual: true });
    const answer = fakeOutput({ title: '', kind: 'task' });
    const r = await withEnv({ QED_FAKE_OUTPUT: answer }, () => cli(['--repo', root, 'edit', 'T-003', NEW_TEXT]));
    expect(r.code).toBe(0);
    expect(readTask(root, 'T-003')).toMatchObject({ title: NEW_TITLE, kind: 'analysis', kind_manual: true, linked: true });
  });

  it('refuses by the rules and writes nothing', async () => {
    const root = linkedRepo();
    const before = fs.readFileSync(readTask(root, 'T-003').path, 'utf8');
    const refused = async (args: string[]) => {
      const r = await cli(['--repo', root, 'edit', ...args]);
      expect(r.code).toBe(1);
      return r.lines;
    };
    expect(await refused(['T-002', 'другой текст'])).toEqual([
      'T-002 «Кэш ответов API» в работе — текст меняют, только пока задача в очереди → дополни описание в её сессии (qed describe T-002 --append)',
    ]);
    expect(await refused(['T-001', 'другой текст'])).toEqual(['T-001 «Хранилище задач и решений в репо» готова — текст меняют, только пока задача в очереди']);
    expect(await refused(['T-003', '   \n  '])).toEqual(['текст задачи пустой — напиши, что нужно сделать']);
    expect(await refused(['T-003', 'текст\n## Раздел'])).toEqual(['строка «## Раздел»: заголовок уровня 1–2 разобьёт карточку на секции — используй ### или список']);
    expect(await refused(['T-003', 'текст\n```\nкод'])).toEqual(['незакрытый блок кода ``` — закрой его']);
    // the same text up to CRLF and outer blanks is no change
    expect(await refused(['T-003', `\r\n  ${OLD_TEXT}  \r\n`])).toEqual(['T-003 «Сброс кэша по вебхуку»: текст не изменился — сохранять нечего']);
    expect(await refused(['T-003'])).toEqual(['нечего записывать: передай новый текст аргументом или через --stdin']);
    expect(await refused(['T-003', 'текст', '--stdin'])).toEqual(['новый текст — один: аргументом или через --stdin']);
    expect(await refused(['T-999', 'текст'])).toEqual(['задача T-999 не найдена']);
    expect(await refused(['foo', 'текст'])).toEqual(['задача foo не найдена']);
    const j = await cli(['--repo', root, 'edit', 'T-003', '--json', 'a\n# b']);
    expect(j.code).toBe(1);
    expect(JSON.parse(j.out)).toEqual({ ok: false, task: 'T-003', violations: ['строка «# b»: заголовок уровня 1–2 разобьёт карточку на секции — используй ### или список'] });
    writeTask(root, { ...readTask(root, 'T-003'), status: 'dropped' }, { touch: false });
    expect(await refused(['T-003', 'другой текст'])).toEqual(['T-003 «Сброс кэша по вебхуку» отменена — текст меняют, только пока задача в очереди']);
    writeTask(root, { ...readTask(root, 'T-003'), status: 'backlog' }, { touch: false });
    expect(fs.readFileSync(readTask(root, 'T-003').path, 'utf8')).toBe(before);
  });

  it('--base-sha: the text the edit started from must still be the card’s, else nothing is written', async () => {
    const root = linkedRepo();
    const before = fs.readFileSync(readTask(root, 'T-003').path, 'utf8');
    // another board saved meanwhile: the editor started from a text the card no longer has
    const stale = await cli(['--repo', root, 'edit', 'T-003', '--no-ai', '--base-sha', textSha('прежний текст'), NEW_TEXT]);
    expect(stale.code).toBe(1);
    expect(stale.lines).toEqual(['T-003 «Сброс кэша по вебхуку»: текст задачи изменили, пока его правили → открой правку заново']);
    expect(fs.readFileSync(readTask(root, 'T-003').path, 'utf8')).toBe(before);
    // the same text up to CRLF and outer blanks is the same base; upper-case hex too
    const ok = await cli(['--repo', root, 'edit', 'T-003', '--no-ai', '--base-sha', textSha(`\r\n${OLD_TEXT}\r\n`).toUpperCase(), NEW_TEXT]);
    expect(ok.code).toBe(0);
    expect(taskTextOf(readTask(root, 'T-003').body)).toBe(NEW_TEXT);
    // not a hash at all: an error of the call (exit 2), not a refusal
    await expect(cli(['--repo', root, 'edit', 'T-003', '--no-ai', '--base-sha', 'abc', 'текст'])).rejects.toThrow(/--base-sha: «abc» — не sha256/);
  });

  it('a paused task with a worktree: the edit goes to the card there, the main checkout keeps its copy', async () => {
    const root = linkedRepo();
    const wt = taskWorktree(root, 'T-003');
    writeTask(wt, readTask(root, 'T-003')); // the copy the server made when the session opened
    const mainBefore = fs.readFileSync(readTask(root, 'T-003').path, 'utf8');
    const r = await cli(['--repo', root, 'edit', 'T-003', '--no-ai', NEW_TEXT]);
    expect(r.code).toBe(0);
    expect(sectionText(readTask(wt, 'T-003').body, 'Задача')).toBe(NEW_TEXT);
    expect(fs.readFileSync(readTask(root, 'T-003').path, 'utf8')).toBe(mainBefore);
  });

  it('markdown inside the text is kept as written; a «##» inside a code block does not split the card', () => {
    const root = linkedRepo();
    const text = 'Первая строка\n\n### Подробнее\n- пункт\n\n```\n## не заголовок\n```';
    const r = editTask(root, 'T-003', text, { ai: false });
    expect(taskTextOf(r.task.body)).toBe(text);
    expect(sectionText(r.task.body, 'Критерии готовности')).toBe('- [ ] вебхук сбрасывает ключ');
  });

  it('a card without «Задача» gets the section on top, in place of the text it starts with', () => {
    const body = '## Связи\n- связей нет\n\n## Заметки\n';
    expect(withTaskText(body, 'текст')).toBe('## Задача\nтекст\n\n## Связи\n- связей нет\n\n## Заметки\n');
    expect(withTaskText('', 'текст')).toBe('## Задача\nтекст\n');
    expect(withTaskText('## Задача\nстарый\n\n## Заметки\n', 'новый\n\nабзац')).toBe('## Задача\nновый\n\nабзац\n\n## Заметки\n');
    // an old or hand-made card: its text before the first «## » is the task's text — replaced, not left under the new one
    const old = 'Старый текст без раздела\n```\n## не заголовок\n```\n\n## Заметки\n';
    expect(taskTextOf(old)).toBe('Старый текст без раздела\n```\n## не заголовок\n```');
    expect(withTaskText(old, 'новый')).toBe('## Задача\nновый\n\n## Заметки\n');
    expect(taskTextOf('только текст')).toBe('только текст');
    expect(withTaskText('только текст', 'новый')).toBe('## Задача\nновый\n');
    const t = { id: 'T-009', title: 'x', body, linked: true, kind: 'analysis', builds_on: [{ decision: MANUAL, reason: '' }] } as unknown as Task;
    const card = editedCard(t, 'новый текст', () => undefined);
    expect(card).toMatchObject({ title: 'новый текст', linked: false, builds_on: undefined });
    expect(card.kind).toBeUndefined();
    expect(card.body).toBe('## Задача\nновый текст\n\n## Связи\n- связей нет\n\n## Заметки\n');
  });

  it('a card no search has linked keeps the links a person gave: the next search adds to them, as «повторить» does', async () => {
    // fixture T-003: made with --parent/--depends/--related/--tags, its search never ran (linked: false)
    const root = fixtureRepo();
    const before = readTask(root, 'T-003');
    const r = await cli(['--repo', root, 'edit', 'T-003', '--no-ai', NEW_TEXT]);
    expect(r.code).toBe(0);
    const t = readTask(root, 'T-003');
    expect(t).toMatchObject({ title: NEW_TITLE, linked: false, parent: 'T-002', depends_on: ['T-002'], related: ['T-001'], tags: ['cache', 'webhook'] });
    expect(sectionText(t.body, 'Задача')).toBe(NEW_TEXT);
    expect(sectionText(t.body, 'Связи')).toBe(sectionText(before.body, 'Связи'));
    const answer = fakeOutput({ title: 'Сброс кэша по событиям очереди', related: ['T-001'], tags: ['очередь'], reasons: { 'T-001': 'то же хранилище → вместе' } });
    await withEnv({ QED_FAKE_OUTPUT: answer }, () => cli(['--repo', root, 'link', 'T-003']));
    expect(readTask(root, 'T-003')).toMatchObject({ title: 'Сброс кэша по событиям очереди', linked: true, parent: 'T-002', depends_on: ['T-002'], related: ['T-001'], tags: ['cache', 'webhook', 'очередь'] });
  });

  it('--stdin through a real process: cyrillic, quotes, CRLF; empty stdin is refused', () => {
    const root = linkedRepo();
    const pkg = path.resolve(HERE, '../..');
    const tsx = path.join(pkg, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const run = (args: string[], input: string) =>
      spawnSync(process.execPath, [tsx, path.join(pkg, 'src', 'cli.ts'), ...args, '--repo', root], { input, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    let p = run(['edit', 'T-003', '--stdin', '--no-ai'], 'Очередь «событий» и "кавычки"\r\n\r\nвторой абзац — $HOME и `код`\r\n');
    expect(p.stderr).toBe('');
    expect(p.status).toBe(0);
    expect(p.stdout).toBe('T-003 «Очередь «событий» и "кавычки"»: текст изменён\nпоиск связей: не запускался (флаг --no-ai)\n');
    expect(taskTextOf(readTask(root, 'T-003').body)).toBe('Очередь «событий» и "кавычки"\n\nвторой абзац — $HOME и `код`');
    p = run(['edit', 'T-003', '--stdin', '--no-ai'], '');
    expect(p.status).toBe(1);
    expect(p.stderr).toBe('текст задачи пустой — напиши, что нужно сделать\n');
  }, 90_000);
});
