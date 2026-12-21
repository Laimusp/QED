// The board runs on Safari 16.0 (an iPhone 8 stays on iOS 16, T-216): no syntax Safari before 16.4 cannot parse may
// reach the bundle. A regex lookbehind (`(?<=…)`, `(?<!…)`) is the one that hurts: a regex literal with it is a
// SyntaxError of the whole bundle (a blank board); the build (ui/vite.config.ts, target safari16) turns it into
// `new RegExp`, which still throws where it runs. The UI and the `src/shared` modules it imports are checked here by
// their syntax tree: comments and plain strings do not count.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** A group opening `(?<=` or `(?<!` that is not an escaped `\(`. */
const LOOKBEHIND_RE = /(?:^|[^\\])(?:\\\\)*\(\?<[=!]/;

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

/** The regex sources of a file: regex literals and the literal text given to `RegExp(…)` / `new RegExp(…)`. */
function regexSources(file: string): { line: number; text: string }[] {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);
  const found: { line: number; text: string }[] = [];
  const at = (n: ts.Node, text: string) => found.push({ line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, text });
  const visit = (n: ts.Node): void => {
    if (ts.isRegularExpressionLiteral(n)) at(n, n.text.slice(1, n.text.lastIndexOf('/')));
    else if ((ts.isNewExpression(n) || ts.isCallExpression(n)) && ts.isIdentifier(n.expression) && n.expression.text === 'RegExp') {
      const a = n.arguments?.[0];
      if (a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))) at(a, a.text);
      else if (a && ts.isTemplateExpression(a)) at(a, [a.head.text, ...a.templateSpans.map((s) => s.literal.text)].join(''));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

describe('доска на Safari 16.0', () => {
  it('проверка lookbehind находит его и только его', () => {
    for (const s of ['(?<!a)b', 'x(?<=y)', '\\\\(?<!a)']) expect(LOOKBEHIND_RE.test(s), s).toBe(true);
    for (const s of ['(?<name>a)', '\\(?<!a', '(?:a)(?=b)(?!c)', 'a<!b']) expect(LOOKBEHIND_RE.test(s), s).toBe(false);
  });

  it('ни один regex интерфейса и src/shared не смотрит назад (lookbehind)', () => {
    const files = [...sources(path.join(root, 'ui', 'src')), ...sources(path.join(root, 'src', 'shared'))];
    expect(files.length).toBeGreaterThan(50);
    const bad = files.flatMap((f) =>
      regexSources(f)
        .filter((r) => LOOKBEHIND_RE.test(r.text))
        .map((r) => `${path.relative(root, f).split(path.sep).join('/')}:${r.line}  /${r.text}/`),
    );
    expect(bad, 'lookbehind: проверяй символ перед совпадением в коде (ui/src/lib/markdown.ts, glued)').toEqual([]);
  });
});
