// SPEC.md, ui/DESIGN.md and ui/design/*.md (T-118): sections without numbers, every reference to a section names an
// existing one, a new part of the interface lives in its own file. Two task branches that both add a section at the end
// of one file collide on merge; a numbered heading invites exactly that.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rel = (p: string) => path.relative(root, p).split(path.sep).join('/');

const SPEC = 'SPEC.md';
const DESIGN = 'ui/DESIGN.md';
const PARTS = 'ui/design';

/** The sections of ui/DESIGN.md: the design system itself. A part of the interface is a file in ui/design/. */
const CORE_SECTIONS = [
  'Диагноз v1',
  'Обзор референсов 2025–2026',
  'Токены',
  'Правила',
  'Набор иконок',
  'Витрина',
  'Раскладка и компоненты',
  'Самопроверка v2',
  'Старые номера разделов',
];

const HEAD_RE = /^(#{1,6})\s+(.*?)\s*$/;
const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const NUMBERED_RE = /^#{2,3}\s+\d+(?:\.\d+)?\.?\s/;
/** a reference by number — except other documents' numbering (RFC 8555 §7.3, X.690 §8.19, plan §4) */
const NUMBER_REF_RE = /§\s?\d/g;
const FOREIGN_RE = /(?:RFC\s*\d+|X\.690|\bplan(?:-ru)?)(?:\s*§\s?[\d.]+\s*(?:,|\/|и)?)*\s*$/;
const PATH_RE = /ui\/design\/([a-z0-9-]+)\.md/g;
const PREFIX_RE = /(`?ui\/design\/[a-z0-9-]+\.md`?|`?(?:ui\/)?DESIGN(?:\.md)?`?|`?SPEC(?:\.md)?`?)\s*$/;
/** between two references of one list: «SPEC §«А», §«Б»», «§«А» п.2 / §«Б»», «§«А» «Пункт», §«Б»» */
const CHAIN_RE = /^(?:\s*п\.\s?\d+)?(?:\s*«[^»]*»|\s*`[^`]*`)?\s*(?:,|\/|и|или|либо)?\s*$/;

/** The name a reference uses: the heading up to «: » / « — » outside parentheses, without a trailing «(…)». */
function refName(title: string): string {
  let depth = 0;
  let cut = title.length;
  for (let i = 0; i < title.length; i++) {
    const c = title[i];
    if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (title.startsWith(': ', i) || title.startsWith(' — ', i))) {
      cut = i;
      break;
    }
  }
  let t = title.slice(0, cut).trimEnd();
  if (t.endsWith(')')) {
    let d = 0;
    for (let k = t.length - 1; k >= 0; k--) {
      if (t[k] === ')') d++;
      else if (t[k] === '(' && --d === 0) {
        t = t.slice(0, k);
        break;
      }
    }
  }
  return t.trim();
}

interface Heading {
  line: number;
  level: number;
  text: string;
}

function headings(text: string): Heading[] {
  const out: Heading[] = [];
  let fence: string | null = null;
  text.split('\n').forEach((line, i) => {
    const f = FENCE_RE.exec(line);
    if (f) {
      if (fence === null) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      return;
    }
    if (fence !== null) return;
    const h = HEAD_RE.exec(line);
    if (h) out.push({ line: i + 1, level: h[1].length, text: h[2] });
  });
  return out;
}

const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
const partFiles = () => fs.readdirSync(path.join(root, PARTS)).filter((f) => f.endsWith('.md')).sort().map((f) => `${PARTS}/${f}`);
const docFiles = () => [SPEC, DESIGN, ...partFiles()];

/** Section names of each document (the first `#` of a file is its title, not a section). */
function sectionNames(): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const f of docFiles()) m.set(f, headings(read(f)).filter((h) => h.level >= 2).map((h) => refName(h.text)));
  return m;
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'screenshots', '.git', '.qed', 'fixtures']);
const TEXT_RE = /\.(?:ts|tsx|mjs|cjs|js|css|md|html|cs|yaml|yml|sh|ps1)$/;

function walk(dir: string, out: string[]): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (TEXT_RE.test(e.name)) out.push(rel(p));
  }
  return out;
}

/** Files that may reference sections: the code, the docs, the skills, CLAUDE.md. */
function sourceFiles(): string[] {
  const out = ['CLAUDE.md', 'README.md', SPEC].filter((f) => fs.existsSync(path.join(root, f)));
  for (const d of ['src', 'ui', 'test', 'skills', 'scripts', 'docs']) if (fs.existsSync(path.join(root, d))) walk(path.join(root, d), out);
  return out.filter((f) => f !== 'test/docs.test.ts');
}

/** The document a reference without a prefix means in `file`. */
function defaultDoc(file: string): string | null {
  if (file === SPEC || file === DESIGN || file.startsWith(`${PARTS}/`)) return file;
  if (file.startsWith('ui/')) return DESIGN;
  return null;
}

function docOfPrefix(prefix: string): string {
  const p = prefix.replace(/`/g, '');
  if (p.startsWith('SPEC')) return SPEC;
  if (p.startsWith(`${PARTS}/`)) return p;
  return DESIGN;
}

/** Problems of section references in one file, «file:line: what». */
function referenceProblems(file: string, names: Map<string, string[]>): string[] {
  const problems: string[] = [];
  read(file).split('\n').forEach((line, i) => {
    const at = `${file}:${i + 1}`;
    for (const m of line.matchAll(NUMBER_REF_RE)) {
      if (!FOREIGN_RE.test(line.slice(0, m.index))) problems.push(`${at}: ссылка на раздел по номеру «${line.slice(m.index, m.index + 8)}» → имя раздела: §«Имя»`);
    }
    for (const m of line.matchAll(PATH_RE)) {
      if (!fs.existsSync(path.join(root, m[0]))) problems.push(`${at}: нет файла ${m[0]}`);
    }
    let chain: string | null = null;
    let lastEnd = -1;
    let from = 0;
    for (;;) {
      const k = line.indexOf('§«', from);
      if (k < 0) break;
      const before = line.slice(0, k);
      const pm = PREFIX_RE.exec(before);
      let doc: string | null;
      if (pm) doc = docOfPrefix(pm[1]);
      else if (chain && CHAIN_RE.test(line.slice(lastEnd, k))) doc = chain;
      else doc = defaultDoc(file);
      const rest = line.slice(k + 2);
      if (!doc) {
        problems.push(`${at}: ссылка ${line.slice(k, k + 40)}… без документа → впиши перед ней SPEC или ui/DESIGN.md`);
        from = k + 2;
        continue;
      }
      const known = names.get(doc);
      const name = known
        ?.filter((n) => rest.startsWith(`${n}»`))
        .sort((a, b) => b.length - a.length)[0];
      if (!known) problems.push(`${at}: нет документа ${doc}`);
      else if (name === undefined) problems.push(`${at}: в ${doc} нет раздела «${rest.split('»')[0]}»`);
      const end = k + 2 + (name !== undefined ? name.length + 1 : 0);
      chain = doc;
      lastEnd = end;
      from = Math.max(end, k + 2);
    }
  });
  return problems;
}

describe('docs', () => {
  it('справка использует файлы из комплекта, без местного архива снимков', () => {
    for (const file of ['README.md', 'CLAUDE.md', ...docFiles()]) {
      expect(read(file), file).not.toMatch(/(?:^|[\s(`"'])(?:ui\/)?screenshots\//m);
    }
    for (const [, target] of read('README.md').matchAll(/(?:\]\(|(?:src|href)=")([^)"\s#]+)/g)) {
      if (/^[a-z]+:/i.test(target)) continue;
      expect(fs.existsSync(path.resolve(root, target)), target).toBe(true);
    }
  });

  it('no numbered section headings', () => {
    const problems: string[] = [];
    for (const f of docFiles()) {
      for (const h of headings(read(f))) if (NUMBERED_RE.test(`${'#'.repeat(h.level)} ${h.text}`)) problems.push(`${f}:${h.line}: ${h.text}`);
    }
    expect(problems).toEqual([]);
  });

  it('section names are unique in each document', () => {
    const problems: string[] = [];
    for (const [f, list] of sectionNames()) {
      const seen = new Set<string>();
      for (const n of list) {
        if (seen.has(n)) problems.push(`${f}: два раздела «${n}»`);
        seen.add(n);
      }
    }
    expect(problems).toEqual([]);
  });

  it('ui/DESIGN.md keeps the design system; a part of the interface is a file of ui/design/ with its own title', () => {
    const extra = headings(read(DESIGN))
      .filter((h) => h.level === 2)
      .map((h) => refName(h.text))
      .filter((n) => !CORE_SECTIONS.includes(n));
    expect(extra, 'новая часть интерфейса — новый файл ui/design/<имя>.md; общий раздел дизайн-системы — впиши его имя в CORE_SECTIONS этого теста').toEqual([]);
    for (const f of partFiles()) {
      const hs = headings(read(f));
      expect(hs[0]?.level, `${f}: первая строка — заголовок «# …»`).toBe(1);
      expect(hs.filter((h) => h.level === 1).length, `${f}: один заголовок «# …»`).toBe(1);
    }
  });

  it('every section reference names an existing section', () => {
    const names = sectionNames();
    const problems = sourceFiles().flatMap((f) => referenceProblems(f, names));
    expect(problems).toEqual([]);
  });

  it('the name of a reference: the heading up to «: » or « — », without a trailing parenthesis', () => {
    expect(refName('Токены (`tokens.css`): старое → новое')).toBe('Токены');
    expect(refName('Команды CLI (`qed`; `src/cli.ts` — диспетчер, команды регистрируют модули через `register(program)`)')).toBe('Команды CLI');
    expect(refName('Объём групп (T-097): самопроверка')).toBe('Объём групп');
    expect(refName('Экран «Сервер QED выключен»')).toBe('Экран «Сервер QED выключен»');
  });
});
