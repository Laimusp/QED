import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { ValidationFailure } from '../cli.js';
import { REQUIRED_SECTIONS, analysisFileOf, basisIn, builtOnIn, findSection, parseSections } from '../shared/schema.js';
import { newTask, parseRecordFile, readTask, writeTask } from '../shared/store.js';
import { analysisPath, draft, footingLines, keyFiles, skeletonBody } from './draft.js';
import { start } from './fsm.js';
import { validateRecord } from './validate.js';
import { addTask, isolateHome, makeRepo, writeFile } from './testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

const REVISES_HINT =
  '<!-- пункт старой записи, который эта меняет, а запись целиком не заменяет: «- D-…: какой пункт и что теперь»; qed done допишет в неё «Пересмотрено»; нечего — оставь пустым -->';
const BUILT_ON_HINT = '<!-- записи, которые ты открывал и на которые правда опирался: «- D-… «выбор»»; нет ни одной — «нет» -->';
const BASIS_HINT = [
  '<!-- на чём стоит выбор: 1–5 строк, по строке на пункт',
  '  - вкус: <что выбрал человек — его словами, не пересказом>',
  '  - факт: <что проверено> (<источник: замер, код, документ, версия>)',
  '  - допущение: <оценка или догадка агента: не проверена, а выбор на ней держится; отказ от варианта по оценке — тоже>',
  '  не знаешь, проверено ли, — это допущение -->',
];
const DECISION_HINT_0 = '<!-- первая строка — что выбрали и что из этого следует, до 140 символов: это строка записи в оглавлении решений; без px, цветов и имён функций; всего не больше 5 строк -->';

describe('skeletonBody', () => {
  it('has the required sections in SPEC order, «На чём стоит» under «Решение», then «Пересматривает» and «Опирался на»', () => {
    const titles = (cls: 0 | 1 | 2) => parseSections(skeletonBody(cls)).filter((s) => s.level === 2).map((s) => s.title);
    const tail = ['Пересматривает', 'Опирался на'];
    expect(titles(0)).toEqual(['Решение', 'На чём стоит', 'Доказательства', ...tail]);
    expect(titles(1)).toEqual(['Проблема', 'Альтернативы', 'Решение', 'На чём стоит', 'Что опровергнет решение', 'Доказательства', 'Не проверено', ...tail]);
    expect(titles(2)).toEqual(['Проблема', 'Альтернативы', 'Решение', 'На чём стоит', 'Что опровергнет решение', 'Эксперимент', 'Доказательства', 'Не проверено', ...tail]);
    for (const cls of [0, 1, 2] as const) for (const t of REQUIRED_SECTIONS[cls]) expect(titles(cls)).toContain(t);
    const alts = findSection(parseSections(skeletonBody(1)), 'Альтернативы')!;
    expect(alts.children.map((c) => c.title)).toEqual(['ЗАМЕНИ: вариант', 'ЗАМЕНИ: вариант']);
    expect(alts.children[0].content).toBe('отвергнута: \nопровергло бы:');
    expect(skeletonBody(1)).toMatch(/test: <команда> → exit <код>/);
  });

  it('hints: what was chosen and what follows in the first line of «Решение», short variant titles, the limits of the class', () => {
    expect(skeletonBody(0)).toBe(
      [
        '## Решение',
        DECISION_HINT_0,
        '',
        '## На чём стоит',
        ...BASIS_HINT,
        '',
        '## Доказательства',
        '<!-- по строке на проверку, которую можно перезапустить',
        '  test: <команда> → exit <код> · <ключевая строка вывода>',
        '  code: <путь>:<строка>@HEAD',
        '  doc: <ссылка или путь> — <цитата до 120 символов> -->',
        '',
        '## Пересматривает',
        REVISES_HINT,
        '',
        '## Опирался на',
        BUILT_ON_HINT,
        '',
      ].join('\n'),
    );
    const one = skeletonBody(1);
    expect(one).toMatch(/## Альтернативы\n<!-- 2–3 реальных варианта, каждый меняет файлы или контракт; заголовок — 2–5 слов без путей\n/);
    expect(one).toContain('## Решение\n<!-- первая строка — что выбрали и что из этого следует, до 140 символов: это строка записи в оглавлении решений; без px, цветов и имён функций; дальше — детали -->\n');
    expect(one).toMatch(/## Доказательства\n<!-- по строке на проверку, которую можно перезапустить; нужны две из разных источников — разные виды или разные файлы в code:\n/);
    expect(skeletonBody(2)).toMatch(/## Эксперимент\n<!-- что проверили, сколько времени ушло, что увидели -->\n/);
    // the hint of «На чём стоит» is a comment: an untouched skeleton has no point (`basisIn`)
    expect(basisIn(skeletonBody(1))).toEqual([]);
    // hints are comments: the validator sees an empty skeleton, not filled sections
    for (const cls of [0, 1, 2] as const) expect(skeletonBody(cls)).not.toMatch(/Спайк|draft|spike/);
    // the records the card builds on go into the hint of «Опирался на», not into the section (T-190): the session writes
    // the ones it relied on itself
    const body = skeletonBody(0, { footings: ['- D-2026-10-23-T015 «Анализ — своя карточка»', '- D-2026-10-25-T031'] });
    expect(body).toContain(
      [
        '## Опирался на',
        '<!-- записи, которые ты открывал и на которые правда опирался: «- D-… «выбор»»; нет ни одной — «нет»',
        '  опоры карточки — впиши только те, на которые правда опирался:',
        '  - D-2026-10-23-T015 «Анализ — своя карточка»',
        '  - D-2026-10-25-T031 -->',
        '',
      ].join('\n'),
    );
    expect(builtOnIn(body)).toEqual([]);
  });

  it('keyFiles: at most 5, the largest changes first, tests, fixtures, lock files and docs after the code, the write-up kept', () => {
    const size: Record<string, number> = { 'src/a.ts': 10, 'src/b.ts': 300, 'src/c.ts': 50, 'src/b.test.ts': 900, 'SPEC.md': 800, 'package-lock.json': 5000, 'ui/x.tsx': 40, 'src/d.ts': 5 };
    const files = Object.keys(size);
    expect(keyFiles(files, (f) => size[f] ?? 0)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'ui/x.tsx']);
    expect(keyFiles(['src/b.test.ts', 'SPEC.md'], (f) => size[f] ?? 0)).toEqual(['SPEC.md', 'src/b.test.ts']);
    expect(keyFiles(files, (f) => size[f] ?? 0, ['.qed/analysis/T-001.md'])).toEqual(['.qed/analysis/T-001.md', 'src/a.ts', 'src/b.ts', 'src/c.ts', 'ui/x.tsx']);
    expect(keyFiles([], () => 0)).toEqual([]);
  });

  it('an analysis: «Решение» asks for the choice and the write-up path; the other hints stay', () => {
    const ANALYSIS_HINT =
      '<!-- анализ: первая строка — что выбрали и что из этого следует, до 140 символов, без px, цветов и имён функций; вторая — «Разбор — .qed/analysis/T-030.md»; задачи реализации — только по просьбе -->';
    expect(analysisPath('T-030')).toBe('.qed/analysis/T-030.md');
    for (const cls of [0, 1, 2] as const) {
      const body = skeletonBody(cls, { analysis: analysisPath('T-030') });
      expect(body).toContain(`## Решение\n${ANALYSIS_HINT}\n`);
      expect(body.replace(ANALYSIS_HINT, '')).toBe(skeletonBody(cls).replace(/## Решение\n<!--[^\n]*-->/, '## Решение\n'));
    }
  });
});

describe('draft', () => {
  it('refuses when the task is not in doing', () => {
    const root = makeRepo();
    addTask(root, 'A');
    expect(() => draft(root, 'T-001')).toThrow(ValidationFailure);
    expect(() => draft(root, 'T-001')).toThrow('T-001 «A» в очереди — запись решения пишется только для задачи в работе (начать — qed start T-001)');
    expect(() => draft(root, 'T-009')).toThrow(/не найдена/);
  });

  it('writes a class-0 draft with frontmatter from the task and the diff: keywords instead of the card tags', () => {
    const root = makeRepo();
    addTask(root, 'Кэш ответов API', { tags: ['cache'] });
    start(root, 'T-001');
    writeFile(root, 'src/cache.ts', 'x');
    process.env.QED_MODEL = 'test-model';
    let r;
    try {
      r = draft(root, 'T-001');
    } finally {
      delete process.env.QED_MODEL;
    }
    expect(r.record.id).toBe(`D-${r.record.date}-T001`);
    expect(fs.existsSync(r.record.path)).toBe(true);
    const rec = parseRecordFile(r.record.path);
    expect(rec).toMatchObject({ task: 'T-001', class: 0, status: 'draft', title: 'ЗАМЕНИ: что выбрали (не тема задачи)', files: ['src/cache.ts'], tags: [], keywords: [], model: 'test-model', confidence: 'medium', revisit_when: '' });
    expect(r.detected).toBe(0);
    // a fresh draft must not pass validation
    const v = validateRecord(rec, { root });
    expect(v).toContain('выбор (`title`) не заполнен: там заготовка «ЗАМЕНИ» — напиши, что выбрали');
    expect(v).toContain('секция «Решение» пуста — напиши, что выбрали и почему');
    expect(v).toContain('секция «Доказательства» пуста — добавь строку test:, code: или doc:');
    expect(v.some((l) => l.startsWith('доказательств '))).toBe(false); // the empty section is reported once
    // second draft the same day gets -2
    expect(draft(root, 'T-001').record.id).toBe(`${r.record.id}-2`);
  });

  it('class = max(--class, detected): package.json raises to 1, --class 2 raises further', () => {
    const root = makeRepo();
    addTask(root, 'A');
    start(root, 'T-001');
    writeFile(root, 'package.json', '{}');
    const r1 = draft(root, 'T-001', { class: 0 });
    expect(r1.record.class).toBe(1);
    expect(r1.triggers).toEqual(['package.json']);
    expect(findSection(parseSections(r1.record.body), 'Эксперимент')).toBeUndefined();
    const r2 = draft(root, 'T-001', { class: 2 });
    expect(r2.record.class).toBe(2);
    expect(findSection(parseSections(r2.record.body), 'Эксперимент')).toBeDefined();
    expect(() => draft(root, 'T-001', { class: 5 })).toThrow('--class 5: класс бывает 0, 1 или 2');
    // an untouched class-1 skeleton: one line per problem, the two placeholder variants collapse into one
    const v = validateRecord(parseRecordFile(r1.record.path), { root });
    expect(v).toContain('альтернатива «ЗАМЕНИ: вариант» не заполнена — назови вариант и допиши строки «отвергнута: …» и «опровергло бы: …»');
    expect(v.filter((l) => l.startsWith('альтернатива'))).toHaveLength(1);
    expect(new Set(v).size).toBe(v.length);
    expect(v).toContain('секция «Доказательства» пуста — добавь две строки test:, code: или doc: из разных источников');
  });

  const ANALYSIS_HINT = (id: string) =>
    `<!-- анализ: первая строка — что выбрали и что из этого следует, до 140 символов, без px, цветов и имён функций; вторая — «Разбор — .qed/analysis/${id}.md»; задачи реализации — только по просьбе -->`;

  it('an analysis: the write-up joins the changed files; before it exists the hint still names where it goes', () => {
    const root = makeRepo();
    newTask(root, { title: 'Как делить задачи', kind: 'analysis' });
    start(root, 'T-001');
    const early = draft(root, 'T-001');
    expect(early.record.files).toEqual([]);
    expect(early.record.body).toContain(`## Решение\n${ANALYSIS_HINT('T-001')}\n`);
    fs.rmSync(early.record.path);
    writeFile(root, '.qed/analysis/T-001.md', '## Суть\n- выбор: самостоятельный анализ\n');
    writeFile(root, 'docs/notes.md', 'x\n');
    const r = draft(root, 'T-001', { class: 1 });
    const rec = parseRecordFile(r.record.path);
    expect(rec.files).toEqual(['.qed/analysis/T-001.md', 'docs/notes.md']);
    expect(analysisFileOf(rec.files)).toBe('.qed/analysis/T-001.md');
    expect(r.detected).toBe(0); // the write-up is in .qed/: it does not raise the class
    expect(rec.body).toContain(`## Решение\n${ANALYSIS_HINT('T-001')}\n`);
    // the hint is a comment: an untouched «Решение» is still empty for the validator
    expect(validateRecord(rec, { root })).toContain('секция «Решение» пуста — напиши, что выбрали и почему');
  });

  it('a card without the kind whose session wrote a write-up is drafted as an analysis; a plain task keeps the usual hint', () => {
    const root = makeRepo();
    addTask(root, 'Старая карточка анализа');
    addTask(root, 'Обычная задача');
    start(root, 'T-001');
    start(root, 'T-002');
    writeFile(root, '.qed/analysis/T-001.md', '## Суть\n- выбор\n');
    const a = draft(root, 'T-001');
    expect(a.record.files).toEqual(['.qed/analysis/T-001.md']);
    expect(a.record.body).toContain(ANALYSIS_HINT('T-001'));
    // another task's write-up is not this task's
    const plain = draft(root, 'T-002');
    expect(plain.record.files).toEqual([]);
    expect(plain.record.body).not.toContain('анализ:');
    expect(plain.record.body).toContain(DECISION_HINT_0);
  });

  it('an implementation chosen by hand stays one: no write-up in `files` (it would mark the record an analysis), the usual hint', () => {
    const root = makeRepo();
    newTask(root, { title: 'Сделать кэш по разбору', kind: 'task' });
    start(root, 'T-001');
    writeFile(root, '.qed/analysis/T-001.md', '## Суть\n- выбор\n');
    writeFile(root, 'src/cache.ts', 'x\n');
    const r = draft(root, 'T-001');
    expect(r.record.files).toEqual(['src/cache.ts']);
    expect(analysisFileOf(r.record.files)).toBeNull();
    expect(r.record.body).not.toContain('анализ:');
    expect(r.record.body).toContain(DECISION_HINT_0);
  });

  it('a draft keeps the 5 key files of a large change; «Опирался на» is only its hint', () => {
    const root = makeRepo();
    newTask(root, { title: 'Большая правка', kind: 'task' });
    start(root, 'T-001');
    for (let i = 1; i <= 7; i++) writeFile(root, `src/m${i}.ts`, 'x\n'.repeat(i * 10));
    writeFile(root, 'src/m7.test.ts', 'x\n'.repeat(500));
    const r = draft(root, 'T-001');
    expect(r.record.files).toEqual(['src/m3.ts', 'src/m4.ts', 'src/m5.ts', 'src/m6.ts', 'src/m7.ts']);
    expect(r.record.body).toContain(`## Опирался на\n${BUILT_ON_HINT}\n`);
  });

  it('the records the card builds on are listed with their choice in the hint, not counted as relied on (T-190)', () => {
    const root = makeRepo();
    newTask(root, { title: 'Первая', kind: 'task' });
    start(root, 'T-001');
    const first = draft(root, 'T-001').record;
    writeFile(root, `.qed/decisions/${first.id}.md`, fs.readFileSync(first.path, 'utf8').replace('title: "ЗАМЕНИ: что выбрали (не тема задачи)"', 'title: "Кэш в памяти"').replace('status: draft', 'status: accepted'));
    newTask(root, { title: 'Вторая', kind: 'task' });
    writeTask(root, { ...readTask(root, 'T-002'), builds_on: [{ decision: first.id, reason: 'кэш' }, { decision: 'D-2099-01-01-T009', reason: '' }] });
    expect(footingLines(root, readTask(root, 'T-002'))).toEqual([`- ${first.id} «Кэш в памяти»`, '- D-2099-01-01-T009']);
    start(root, 'T-002');
    const r = draft(root, 'T-002');
    expect(r.record.body).toContain(`  опоры карточки — впиши только те, на которые правда опирался:\n  - ${first.id} «Кэш в памяти»\n  - D-2099-01-01-T009 -->\n`);
    expect(builtOnIn(r.record.body)).toEqual([]);
  });

  it('the write-up is listed once when config.yaml does not ignore .qed/', () => {
    const root = makeRepo();
    newTask(root, { title: 'Как делить задачи', kind: 'analysis' });
    start(root, 'T-001');
    writeFile(root, '.qed/config.yaml', 'classes:\n  ignore: []\n');
    writeFile(root, '.qed/analysis/T-001.md', '## Суть\n');
    const files = draft(root, 'T-001').record.files;
    expect(files).toContain('.qed/tasks/T-001.md'); // .qed/ counts as changes here
    expect(files.filter((f) => f === '.qed/analysis/T-001.md')).toHaveLength(1);
    expect(files).toEqual([...files].sort());
    // another task's write-up among the changes never makes its record an analysis one, nor joins an analysis record
    newTask(root, { title: 'Сделать по разбору', kind: 'task' });
    start(root, 'T-002');
    writeFile(root, '.qed/analysis/T-002.md', '## Суть\n');
    const impl = draft(root, 'T-002').record.files;
    expect(impl).toContain('.qed/tasks/T-002.md');
    expect(analysisFileOf(impl)).toBeNull();
    expect(draft(root, 'T-001').record.files.filter((f) => f.startsWith('.qed/analysis/'))).toEqual(['.qed/analysis/T-001.md']);
  });
});
