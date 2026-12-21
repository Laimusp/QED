import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commit, headHash } from '../shared/git.js';
import { parseRecordFile, parseRecordText, readTask, writeTask } from '../shared/store.js';
import {
  VALIDATED_TTL_MS,
  docContainsQuote,
  evidenceSource,
  flattenViolations,
  flattenWarnings,
  hasFreshValidation,
  pinCodeBody,
  recordWarnings,
  resolveTargets,
  runEvidence,
  validateRecord,
  validateTargets,
  writeValidationStamp,
} from './validate.js';
import { parseEvidence } from '../shared/schema.js';
import { addTask, makeRepo, putRecord, recordText, writeFile } from './testkit.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(here, '../../fixtures');
const FIX_REPO = path.join(FIXTURES, 'repo');

const fixture = (name: string) => parseRecordFile(path.join(FIXTURES, 'records', name), { checkName: false });
const check = (name: string) => validateRecord(fixture(name), { root: FIX_REPO });

describe('recordWarnings: how the record is found later (T-059) — warnings, never a refusal', () => {
  it('a record in the new form has none', () => {
    const root = makeRepo();
    addTask(root, 'A');
    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001' });
    expect(validateTargets(root, 'T-001')).toEqual([{ id: 'D-2026-10-21-T001', path: expect.any(String), violations: [], warnings: [] }]);
  });

  it('a long first line, few keywords, more than 5 files, a wrong «Пересматривает», no «Опирался на»', () => {
    const root = makeRepo();
    addTask(root, 'A');
    addTask(root, 'B');
    putRecord(root, { id: 'D-2026-10-10-T002', task: 'T-002' });
    putRecord(root, { id: 'D-2026-10-11-T002', task: 'T-002' });
    const body = [
      '## Решение',
      `Первая строка ${'очень '.repeat(25)}длинная.`,
      '',
      '## Доказательства',
      'test: node -e "process.exit(0)" → exit 0',
      '',
      '## Пересматривает',
      '- D-2026-10-21-T001: сама себя',
      '- D-2026-10-10-T002: пункт про ключ — теперь с заголовком',
      '- D-2026-10-11-T002',
      '- D-2099-01-01-T009: нет такой',
      '- D-2026-10-12-T002: заменена целиком',
      '',
    ].join('\n');
    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', keywords: ['кэш'], files: ['a', 'b', 'c', 'd', 'e', 'f'], supersedes: [], body });
    const [r] = validateTargets(root, 'T-001');
    expect(r.violations).toEqual([]);
    expect(r.warnings).toEqual([
      'первая строка «Решения» — 172 символа, а в оглавление решений идут 140: оставь в ней, что выбрали и что из этого следует, детали — ниже',
      '`keywords` (ключевые слова): всего 1 — добавь 5–12 слов и синонимов, которыми о решении спросят потом',
      'в `files` 6 файлов — оставь до 5 ключевых, где решение видно в коде',
      '«Пересматривает» называет саму запись — убери эту строку',
      '«Пересматривает»: у D-2026-10-11-T002 не сказано, какой пункт и что теперь — допиши после номера',
      '«Пересматривает»: записи D-2099-01-01-T009 нет — проверь номер',
      '«Пересматривает»: записи D-2026-10-12-T002 нет — проверь номер',
      'нет раздела «## На чём стоит» — по строке на пункт выбора: «- вкус: …» (выбор человека его словами), «- факт: … (источник)», «- допущение: …» (оценка агента, не проверена)',
      'нет раздела «## Опирался на» — перечисли записи, на которые опирался, или напиши «нет»',
    ]);
    expect(flattenWarnings([r])[0]).toMatch(/^D-2026-10-21-T001: предупреждение: первая строка/);
    // a record it replaces whole is no revision of a point
    const rec = parseRecordFile(r.path);
    expect(recordWarnings({ ...rec, supersedes: ['D-2026-10-10-T002'] }, { root })).toContain('«Пересматривает»: D-2026-10-10-T002 уже заменена целиком (`supersedes`) — убери её из «Пересматривает»');
  });

  it('«На чём стоит» (T-177): empty, a line without a kind word, a fact without its source, more than 5 points — warnings only', () => {
    const root = makeRepo();
    addTask(root, 'A');
    const withBasis = (lines: string[]) => {
      const body = ['## Решение', 'Кэш в памяти.', '', '## На чём стоит', ...lines, '', '## Доказательства', 'test: node -e "process.exit(0)" → exit 0', '', '## Опирался на', 'нет', ''].join('\n');
      putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', body });
      const [r] = validateTargets(root, 'T-001');
      expect(r.violations).toEqual([]);
      return r.warnings;
    };
    expect(withBasis(['- вкус: кэш в памяти — так сказал владелец', '- факт: один процесс (код)', '- допущение: второго процесса не будет'])).toEqual([]);
    // another word of a kind reads the same; the source may close with a period
    expect(withBasis(['- выбор: место справа', '- догадка: хватит часа', '- Факт: лимит 32 767 символов (документ Windows).'])).toEqual([]);
    expect(withBasis([])).toEqual(['раздел «На чём стоит» пуст — по строке на пункт выбора: «- вкус: …» (выбор человека его словами), «- факт: … (источник)», «- допущение: …» (оценка агента, не проверена)']);
    expect(withBasis(['- кэш в памяти', '- факт: один процесс'])).toEqual([
      '«На чём стоит», строка 1: «- кэш в памяти» — начни её словом «вкус:», «факт:» или «допущение:»',
      '«На чём стоит», строка 2: у факта не назван источник — допиши в скобках в конце, откуда он: замер, код, документ, версия',
    ]);
    expect(withBasis(Array.from({ length: 6 }, (_, i) => `- вкус: пункт ${i + 1}`))).toEqual(['в «На чём стоит» 6 пунктов — оставь до 5 главных, на которых выбор держится']);
  });

  it('«Опирался на» empty; standing records sharing a key file that «Пересматривает» does not name (T-190)', () => {
    const root = makeRepo();
    for (const t of ['A', 'B', 'C', 'D']) addTask(root, t);
    const title = 'Map с TTL внутри процесса вместо Redis';
    // told: a standing older record of another task with a key file of this one
    putRecord(root, { id: 'D-2026-10-10-T002', task: 'T-002', files: ['src/cache.ts', 'src/x.ts'] });
    // not told: named in «Пересматривает»; replaced; superseded; its files are the whole diff; newer; only minor files shared
    putRecord(root, { id: 'D-2026-10-11-T002', task: 'T-002', files: ['src/cache.ts'] });
    putRecord(root, { id: 'D-2026-10-09-T003', task: 'T-003', files: ['src/cache.ts'] });
    putRecord(root, { id: 'D-2026-10-12-T003', task: 'T-003', files: ['src/y.ts'], supersedes: ['D-2026-10-09-T003'] });
    putRecord(root, { id: 'D-2026-10-08-T003', task: 'T-003', files: ['src/cache.ts'], status: 'superseded' });
    putRecord(root, { id: 'D-2026-10-13-T003', task: 'T-003', files: ['src/cache.ts', 'a', 'b', 'c', 'd', 'e'] });
    putRecord(root, { id: 'D-2026-10-22-T004', task: 'T-004', files: ['src/cache.ts'] });
    putRecord(root, { id: 'D-2026-10-14-T004', task: 'T-004', files: ['src/cache.test.ts', 'SPEC.md'] });
    // a key file of more records than the share allows says little of any one: `src/app.ts` in four of them
    for (const d of ['15', '16', '17', '18']) putRecord(root, { id: `D-2026-10-${d}-T004`, task: 'T-004', files: ['src/app.ts'] });
    const body = [
      '## Решение',
      'Кэш в памяти.',
      '',
      '## На чём стоит',
      '- факт: один процесс (код)',
      '',
      '## Доказательства',
      'test: node -e "process.exit(0)" → exit 0',
      '',
      '## Пересматривает',
      '- D-2026-10-11-T002: ключ теперь с заголовком',
      '',
      '## Опирался на',
      '<!-- опоры карточки:',
      '  - D-2026-10-10-T002 -->',
      '',
    ].join('\n');
    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', files: ['SPEC.md', 'src/app.ts', 'src/cache.test.ts', 'src/cache.ts'], body });
    const [r] = validateTargets(root, 'T-001');
    expect(r.violations).toEqual([]);
    expect(r.warnings).toEqual([
      'раздел «Опирался на» пуст — перечисли записи, на которые правда опирался, или напиши «нет»',
      `задача поменяла \`src/cache.ts\` — ключевой файл записи D-2026-10-10-T002 «${title}»: её пункт стал неверен → строка в «Пересматривает»; верен — ничего не делай`,
    ]);
    // more than five: the newest five, the rest by number (among 77 records seven is a tenth: the file still tells)
    const rec = parseRecordFile(r.path);
    const many = ['01', '02', '03', '04', '05', '06', '07'].map((d) => parseRecordText(recordText({ id: `D-2026-10-${d}-T002`, task: 'T-002', files: ['src/cache.ts'] })));
    const others = Array.from({ length: 70 }, (_, i) => parseRecordText(recordText({ id: `D-2026-09-${String((i % 28) + 1).padStart(2, '0')}-T${100 + i}`, task: `T-${100 + i}`, files: ['src/other.ts'] })));
    const told = recordWarnings(rec, { root, records: [rec, ...many, ...others] }).filter((w) => /поменяла|ещё/.test(w));
    expect(told).toHaveLength(6);
    expect(told[0]).toContain('D-2026-10-07-T002');
    expect(told[5]).toBe('ещё 2 действующие записи с теми же ключевыми файлами: D-2026-10-02-T002, D-2026-10-01-T002');
  });

  it('T-244: a task in work — the files its changes touched, not its record\'s key files; the analyses it builds on that «Пересматривает» does not name', () => {
    const root = makeRepo();
    for (const t of ['A', 'B', 'C', 'D']) addTask(root, t);
    const card = readTask(root, 'T-001');
    writeTask(root, { ...card, status: 'doing', builds_on: [{ decision: 'D-2026-10-12-T002', reason: 'анализ кэша' }, { decision: 'D-2026-10-13-T004', reason: 'пересмотрен' }] });
    putRecord(root, { id: 'D-2026-10-10-T002', task: 'T-002', files: ['src/cache.ts'] });
    putRecord(root, { id: 'D-2026-10-11-T003', task: 'T-003', title: 'Очередь в другом файле', files: ['src/other.ts'] });
    putRecord(root, { id: 'D-2026-10-12-T002', task: 'T-002', title: 'Анализ кэша', files: ['.qed/analysis/T-002.md'] });
    putRecord(root, { id: 'D-2026-10-13-T004', task: 'T-004', title: 'Анализ очереди', files: ['.qed/analysis/T-004.md'] });
    const body = [
      '## Решение',
      'Кэш в памяти.',
      '',
      '## На чём стоит',
      '- факт: один процесс (код)',
      '',
      '## Доказательства',
      'test: node -e "process.exit(0)" → exit 0',
      '',
      '## Пересматривает',
      '- D-2026-10-13-T004: очередь теперь в памяти',
      '',
      '## Опирался на',
      '- D-2026-10-12-T002',
      '',
    ].join('\n');
    // the record names src/cache.ts, the task changed src/other.ts only
    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', files: ['src/cache.ts'], body });
    writeFile(root, 'src/other.ts', 'export const q = [];\n');
    const told = validateTargets(root, 'T-001')[0].warnings;
    expect(told).toEqual([
      'задача опирается на анализ D-2026-10-12-T002 «Анализ кэша»: его вывод стал неверен → строка в «Пересматривает»; верен — ничего не делай',
      'задача поменяла `src/other.ts` — ключевой файл записи D-2026-10-11-T003 «Очередь в другом файле»: её пункт стал неверен → строка в «Пересматривает»; верен — ничего не делай',
    ]);
    // a task without changes of code: nothing of the files; a closed task — its record's key files, as before
    fs.rmSync(path.join(root, 'src', 'other.ts'));
    commit(root, 'записи');
    expect(validateTargets(root, 'T-001')[0].warnings.filter((w) => /поменяла/.test(w))).toEqual([
      expect.stringContaining('задача поменяла `src/cache.ts` — ключевой файл записи D-2026-10-10-T002'),
    ]);
    const rec = parseRecordFile(validateTargets(root, 'T-001')[0].path);
    expect(recordWarnings(rec, { root, changed: [] }).filter((w) => /поменяла/.test(w))).toEqual([]);
    writeTask(root, { ...readTask(root, 'T-001'), status: 'done' });
    expect(recordWarnings(rec, { root }).filter((w) => /поменяла/.test(w))).toHaveLength(1);
  });

  it('«Пересмотрено» that `qed index` wrote into a record does not count toward the 80 lines of class 1', () => {
    const root = makeRepo();
    addTask(root, 'A');
    const extra = Array.from({ length: 70 }, (_, i) => `- 2${i}.10.2026 D-2026-10-2${i % 9}-T009 «x»: пункт ${i}`).join('\n');
    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', cls: 1, body: `${recordText({ id: 'x', task: 'T-001', cls: 1 }).split('---\n')[2]}\n## Пересмотрено\n${extra}\n` });
    expect(validateTargets(root, 'T-001')[0].violations).toEqual([]);
  });
});

describe('validateRecord on fixtures', () => {
  it('accepts the three valid records', () => {
    expect(check('valid-class0.md')).toEqual([]);
    expect(check('valid-class1.md')).toEqual([]);
    expect(check('valid-class2.md')).toEqual([]);
  });

  it('class 0 without evidence', () => {
    const v = check('invalid-class0-no-evidence.md');
    expect(v.some((l) => /^«Доказательства», строка 1: «.+» — не доказательство \(нужен вид: test: <команда> → exit <код> \| code: <путь>:<строка>@HEAD \| doc: <ссылка или путь> — <цитата>\)$/.test(l))).toBe(true);
    expect(v).toContain('доказательств 0, а для класса 0 нужно не меньше 1 — добавь строки test:, code: или doc:');
  });

  it('class 1 without falsifier (and empty revisit_when)', () => {
    const v = check('invalid-class1-no-falsifier.md');
    expect(v).toContain('секция «Что опровергнет решение» пуста — напиши наблюдение, после которого решение пересматривают');
    expect(v).toContain('не заполнено `revisit_when` (когда пересмотреть решение) — для класса 1 это обязательно');
  });

  it('class 1 with one alternative', () => {
    const v = check('invalid-class1-one-alternative.md');
    expect(v).toEqual(['в «Альтернативах» 1 вариант — нужно 2–3, каждый подразделом «### <вариант>»']);
  });

  it('class 1 with a single evidence source', () => {
    const v = check('invalid-class1-single-source.md');
    expect(v).toEqual(['все доказательства из одного источника — для класса 1 нужен второй: другой вид (test:, code:, doc:) или code: из другого файла']);
  });

  it('tolerates CRLF line endings', () => {
    const text = fs.readFileSync(path.join(FIXTURES, 'records', 'valid-class1.md'), 'utf8').replace(/\r?\n/g, '\r\n');
    const rec = parseRecordText(text);
    expect(validateRecord(rec, { root: FIX_REPO })).toEqual([]);
  });
});

describe('validateRecord semantics', () => {
  const task = { id: 'T-002', title: 'Кэш ответов API' };
  const ctx = { root: FIX_REPO, getTask: (id: string) => (id === 'T-002' ? ({ ...task } as any) : null), recordExists: (id: string) => id === 'D-2026-10-18-T002' };
  const rec = (o: Parameters<typeof recordText>[0]) => parseRecordText(recordText(o));

  it('title must differ from the task title and not be a placeholder', () => {
    expect(validateRecord(rec({ id: 'D-2026-10-21-T002', task: 'T-002', title: 'кэш ОТВЕТОВ api' }), ctx)).toEqual(['выбор (`title`) повторяет название задачи — напиши, что выбрали, а не тему']);
    expect(validateRecord(rec({ id: 'D-2026-10-21-T002', task: 'T-002', title: 'ЗАМЕНИ: что выбрали' }), ctx)).toEqual(['выбор (`title`) не заполнен: там заготовка «ЗАМЕНИ» — напиши, что выбрали']);
  });

  it('task must exist, id must match task, supersedes must exist', () => {
    expect(validateRecord(rec({ id: 'D-2026-10-21-T009', task: 'T-009' }), ctx)).toEqual(['задачи T-009 нет — проверь `task`']);
    expect(validateRecord(rec({ id: 'D-2026-10-21-T003', task: 'T-002' }), ctx)).toEqual(['номер записи D-2026-10-21-T003 — от задачи T-003, а в `task` стоит T-002: поправь `task`']);
    const v = validateRecord(rec({ id: 'D-2026-10-21-T002', task: 'T-002', supersedes: ['D-2026-10-18-T002', 'D-2026-10-01-T002', 'D-2026-10-21-T002'] }), ctx);
    expect(v).toEqual(['`supersedes`: записи D-2026-10-01-T002 нет — исправь номер или убери', '`supersedes` указывает на саму запись — убери этот номер']);
    expect(validateRecord(rec({ id: 'D-2026-10-21-T002', task: 'T-002', supersedes: ['D-1'] }), ctx)).toEqual(['`supersedes`: «D-1» не номер записи вида D-2026-10-21-T042 — исправь или убери']);
  });

  it('class 0: decision ≤ 5 lines, missing sections reported', () => {
    const body = `## Решение\n1\n2\n3\n4\n5\n6\n\n## Доказательства\ntest: x → exit 0\n`;
    expect(validateRecord(rec({ id: 'D-2026-10-21-T002', task: 'T-002', body }), ctx)).toEqual(['в секции «Решение» 6 строк — для класса 0 не больше 5, сократи']);
    expect(validateRecord(rec({ id: 'D-2026-10-21-T002', task: 'T-002', body: '## Решение\nx\n' }), ctx)).toEqual(['нет секции «## Доказательства» — добавь её']);
  });

  it('class 1: alternatives need both lines, placeholders rejected, body ≤ 80 lines, code: with different files counts as two sources', () => {
    const base = recordText({ id: 'D-2026-10-21-T002', task: 'T-002', cls: 1 });
    const broken = base.replace('отвергнута: второй процесс ради одного клиента.\n', '').replace('### Без кэша', '### ЗАМЕНИ: вариант');
    const v = validateRecord(parseRecordText(broken), ctx);
    expect(v).toContain('альтернатива «Redis»: не заполнена строка «отвергнута: …» — напиши, почему её не выбрали');
    expect(v).toContain('альтернатива «ЗАМЕНИ: вариант»: в заголовке заготовка «ЗАМЕНИ» — назови вариант');
    const noRefute = base.replace('опровергло бы: второй воркер.\n', 'опровергло бы: \n');
    expect(validateRecord(parseRecordText(noRefute), ctx)).toEqual(['альтернатива «Redis»: не заполнена строка «опровергло бы: …» — напиши, при каком факте она была бы лучше']);

    const long = base.replace('## Не проверено\n', '## Не проверено\n' + Array.from({ length: 70 }, (_, i) => `строка ${i}`).join('\n') + '\n');
    // «На чём стоит» is the record's text too: its header and two points count
    expect(validateRecord(parseRecordText(long), ctx)).toEqual(['в записи 93 строки — для класса 1 не больше 80, сократи']);

    const twoCode = rec({ id: 'D-2026-10-21-T002', task: 'T-002', cls: 1, evidence: ['code: src/a.ts:1@HEAD', 'code: src/b.ts:1@HEAD'] });
    expect(validateRecord(twoCode, ctx)).toEqual([]);
    const sameCode = rec({ id: 'D-2026-10-21-T002', task: 'T-002', cls: 1, evidence: ['code: src/a.ts:1@HEAD', 'code: src/a.ts:7@HEAD'] });
    expect(validateRecord(sameCode, ctx)).toEqual(['все доказательства из одного источника — для класса 1 нужен второй: другой вид (test:, code:, doc:) или code: из другого файла']);
    expect(evidenceSource(parseEvidence('doc: https://x — y')!)).toBe('doc');
  });

  it('class 2 requires a spike and ends up provisional-capable', () => {
    const noSpike = recordText({ id: 'D-2026-10-21-T002', task: 'T-002', cls: 2 }).replace(/## Эксперимент[\s\S]*?\n\n/, '');
    expect(validateRecord(parseRecordText(noSpike), ctx)).toEqual(['нет секции «## Эксперимент» — добавь её']);
    expect(validateRecord(rec({ id: 'D-2026-10-21-T002', task: 'T-002', cls: 2 }), ctx)).toEqual([]);
    // records written before 21.10.2026 have «## Спайк»: still accepted (alias in shared/schema.ts)
    const oldSpike = recordText({ id: 'D-2026-10-21-T002', task: 'T-002', cls: 2 }).replace('## Эксперимент', '## Спайк');
    expect(validateRecord(parseRecordText(oldSpike), ctx)).toEqual([]);
    const emptySpike = recordText({ id: 'D-2026-10-21-T002', task: 'T-002', cls: 2 }).replace('Прогнали 1000 запросов, бюджет 30 минут: очередь не растёт.', '');
    expect(validateRecord(parseRecordText(emptySpike), ctx)).toEqual(['секция «Эксперимент» пуста — напиши, что проверили и сколько времени ушло']);
  });

  it('«Не проверено» may say «нет» but must not be empty', () => {
    const t = recordText({ id: 'D-2026-10-21-T002', task: 'T-002', cls: 1 });
    expect(validateRecord(parseRecordText(t.replace('Ответы больше 1 МБ.', 'нет')), ctx)).toEqual([]);
    expect(validateRecord(parseRecordText(t.replace('Ответы больше 1 МБ.', '<!-- заполни -->')), ctx)).toEqual(['секция «Не проверено» пуста — перечисли, что не проверено, или напиши «нет»']);
  });
});

describe('--run', () => {
  it('re-runs tests, checks code paths/lines, and verifies local doc: quotes', () => {
    const root = makeRepo();
    writeFile(root, 'src/a.ts', 'line1\nline2\nline3\n');
    writeFile(root, 'docs/x.md', 'doc\nесть цитата\nв две строки\n');
    const h = commit(root, 'add a.ts');
    writeFile(root, 'src/a.ts', 'line1\nline2\nline3\nline4\n'); // working tree now has 4 lines, HEAD has 3
    const ev = (s: string) => parseEvidence(s)!;
    const v = runEvidence(
      [
        ev('test: node -e "process.exit(0)" → exit 0'),
        ev('test: node -e "process.exit(3)" → exit 0'),
        ev('code: src/a.ts:4@HEAD'),
        ev('code: src/a.ts:5@HEAD'),
        ev(`code: src/a.ts:3@${h.slice(0, 7)}`),
        ev(`code: src/a.ts:4@${h.slice(0, 7)}`),
        ev('code: src/missing.ts:1@HEAD'),
        ev('code: ../outside.ts:1@HEAD'),
        ev('doc: docs/x.md — есть цитата'),
        ev('doc: docs/x.md — «есть цитата в две строки»'),
        ev('doc: docs/x.md — выдуманная фраза'),
        ev('doc: docs/x.md — «»'),
        ev('doc: docs/nope.md — нет'),
        ev('doc: https://example.com/x — url не проверяется'),
      ],
      root,
    );
    expect(v).toEqual([
      'test: «node -e "process.exit(3)"» вышла с кодом 3, а в записи exit 0 — почини то, что проверяет команда, или исправь exit в записи',
      'code: src/a.ts:5 — в файле 4 строки, проверь номер строки',
      `code: src/a.ts:4@${h.slice(0, 7)} — в файле на этом коммите 3 строки, проверь номер строки`,
      'code: файла src/missing.ts нет — проверь путь',
      'code: ../outside.ts — вне папки проекта, нужен путь внутри неё',
      'doc: цитата «выдуманная фраза» не найдена в файле docs/x.md — впиши точную цитату из файла',
      'doc: цитата ««»» не найдена в файле docs/x.md — впиши точную цитату из файла',
      'doc: файла docs/nope.md нет — проверь путь',
    ]);
    expect(docContainsQuote('alpha\r\n  beta', '"alpha beta"')).toBe(true);
    expect(docContainsQuote('alpha beta', 'gamma')).toBe(false);
  });

  it('pins committed clean code: …@HEAD to commit SHA on validate --run, leaves dirty files and closed tasks intact', () => {
    const root = makeRepo();
    addTask(root, 'Кэш ответов API');
    writeFile(root, 'src/a.ts', 'one\ntwo\nthree\n');
    const committedSha = commit(root, 'add src/a.ts');
    writeFile(root, 'src/b.ts', 'dirty new file\n'); // uncommitted

    const body = [
      '## Решение',
      'Кэш в памяти.',
      '',
      '## На чём стоит',
      '- факт: три строки (код)',
      '',
      '## Доказательства',
      '<!-- code: src/a.ts:1@HEAD -->',
      'code: src/a.ts:2@HEAD',
      'code: src/b.ts:1@HEAD',
      '',
      '## Опирался на',
      'нет',
      '',
    ].join('\n');
    const p = putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', body });
    const [res] = validateTargets(root, 'D-2026-10-21-T001', true);
    expect(res.violations).toEqual([]);

    const updated = fs.readFileSync(p, 'utf8');
    const shortSha = committedSha.slice(0, 7);
    expect(updated).toContain(`code: src/a.ts:2@${shortSha}`);
    expect(updated).toContain('<!-- code: src/a.ts:1@HEAD -->');
    expect(updated).toContain('code: src/b.ts:1@HEAD');

    // Fresh stamp matches the newly pinned record on disk
    const recAfter = parseRecordFile(p);
    expect(hasFreshValidation(root, recAfter)).toBe(true);

    // Even after src/a.ts shrinks in working tree, the pinned @<sha> still validates
    writeFile(root, 'src/a.ts', 'only one line\n');
    expect(hasFreshValidation(root, recAfter)).toBe(false); // code changed → stamp invalidated
    expect(validateRecord(recAfter, { root, run: true })).toEqual([]);

    // Closed task record is not rewritten by read-only `validate --run`
    writeFile(root, 'src/a.ts', 'one\ntwo\nthree\nfour\n');
    const secondSha = commit(root, 'update src/a.ts');
    writeTask(root, { ...readTask(root, 'T-001'), status: 'done' });
    const p2 = putRecord(root, { id: 'D-2026-10-22-T001', task: 'T-001', evidence: ['code: src/a.ts:2@HEAD'] });
    expect(validateTargets(root, 'D-2026-10-22-T001', true)[0].violations).toEqual([]);
    expect(fs.readFileSync(p2, 'utf8')).toContain('code: src/a.ts:2@HEAD');

    // pinCodeBody directly on clean committed file pins to the latest commit touching the file
    const pinned = pinCodeBody('## Доказательства\ncode: src/a.ts:2@HEAD\n', root);
    expect(pinned.pinned).toBe(1);
    expect(pinned.body).toContain(`code: src/a.ts:2@${secondSha.slice(0, 7)}`);
    expect(secondSha).toBe(headHash(root));
  });

  it('local validation stamp expires after TTL and survives unrelated card edits', () => {
    const root = makeRepo();
    addTask(root, 'Кэш ответов API');
    writeFile(root, 'src/a.ts', 'export const a = 1;\n');
    const p = putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', evidence: ['code: src/a.ts:1@HEAD'] });
    const rec = parseRecordFile(p);
    const now = Date.now();
    writeValidationStamp(root, rec, now);
    expect(hasFreshValidation(root, rec, now + 1000)).toBe(true);
    expect(hasFreshValidation(root, rec, now + VALIDATED_TTL_MS + 1)).toBe(false);

    // Touching only the task card does not invalidate the stamp
    writeTask(root, { ...readTask(root, 'T-001'), tags: ['updated'] });
    expect(hasFreshValidation(root, rec, now + 1000)).toBe(true);

    // Editing the record text invalidates the stamp
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8') + '\n', 'utf8');
    expect(hasFreshValidation(root, parseRecordFile(p), now + 1000)).toBe(false);
  });
});

describe('targets', () => {
  it('resolves task id, record id and file; flattens with id prefix', () => {
    const root = makeRepo();
    addTask(root, 'Кэш ответов API');
    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001' });
    putRecord(root, { id: 'D-2026-10-21-T001-2', task: 'T-001', title: 'ЗАМЕНИ: x' });
    expect(resolveTargets(root, 'T-001').map((r) => r.id).sort()).toEqual(['D-2026-10-21-T001', 'D-2026-10-21-T001-2']);
    expect(resolveTargets(root, 'D-2026-10-21-T001')[0].id).toBe('D-2026-10-21-T001');
    expect(resolveTargets(root, path.join('.qed', 'decisions', 'D-2026-10-21-T001-2.md'))[0].id).toBe('D-2026-10-21-T001-2');
    expect(() => resolveTargets(root, 'T-099')).toThrow(/не найдена/);
    expect(() => resolveTargets(root, 'nope.md')).toThrow('не найдено: nope.md — укажи номер задачи (T-042), номер записи (D-2026-10-21-T042) или путь к файлу записи');
    const results = validateTargets(root, 'T-001');
    expect(flattenViolations(results)).toEqual(['D-2026-10-21-T001-2: выбор (`title`) не заполнен: там заготовка «ЗАМЕНИ» — напиши, что выбрали']);
  });
});
