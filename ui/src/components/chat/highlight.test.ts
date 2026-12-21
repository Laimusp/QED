// The syntax of a code block in the chat (T-157): six roles, the text given back unchanged, plain where unknown.
import { describe, expect, it } from 'vitest';
import { highlight, HL_MAX, type Run, type Tok } from './highlight';

/** The words of a role, in order: «kw: const, export» reads easier than the runs themselves. */
function of(runs: Run[], t: Tok): string[] {
  return runs.filter((r) => r.t === t).map((r) => r.s.trim());
}
const join = (runs: Run[]) => runs.map((r) => r.s).join('');

describe('highlight', () => {
  it('TypeScript: keywords, functions, types, strings, numbers, comments — the artifact sample of «Глина»', () => {
    const code = [
      '// переподписка после обрыва связи',
      'const RETRY_MS = 2_000;',
      '',
      'export function watchMetrics(socket: Socket, onPoint: (p: Point) => void) {',
      "  socket.on('open', () => subscribe('metrics', { since: lastSeen ?? 0 }));",
      '  socket.on(\'close\', () => setTimeout(() => socket.connect(), RETRY_MS));',
      '}',
    ].join('\n');
    const r = highlight(code, 'ts');
    expect(join(r)).toBe(code);
    expect(of(r, 'com')).toEqual(['// переподписка после обрыва связи']);
    expect(of(r, 'kw')).toEqual(['const', 'export', 'function']);
    expect(of(r, 'num')).toEqual(['2_000', '0']);
    expect(of(r, 'fn')).toEqual(['watchMetrics', 'on', 'subscribe', 'on', 'setTimeout', 'connect']);
    expect(of(r, 'type')).toEqual(['Socket', 'Point', 'void']);
    expect(of(r, 'str')).toEqual(["'open'", "'metrics'", "'close'"]);
    // SCREAMING_CASE is a constant, not a type
    expect(r.some((x) => x.s.includes('RETRY_MS') && x.t)).toBe(false);
  });

  it('new Foo() is a type, a call of a CamelCase function is a function', () => {
    const r = highlight('const m = new Map<string, number>();\nfmt.Println(x)', 'go');
    expect(of(r, 'type')).toContain('Map');
    expect(of(r, 'fn')).toEqual(['Println']);
  });

  it('a template literal runs over lines, a plain string ends at its line', () => {
    const r = highlight('const a = `one\ntwo`;\nconst b = "open\nconst c = 1;', 'js');
    expect(of(r, 'str')).toEqual(['`one\ntwo`', '"open']);
    expect(of(r, 'kw')).toEqual(['const', 'const', 'const']);
    expect(of(r, 'num')).toEqual(['1']);
  });

  it('escapes inside strings do not close them', () => {
    const r = highlight('x = "a \\" b"; y', 'js');
    expect(of(r, 'str')).toEqual(['"a \\" b"']);
  });

  it('numbers never start inside a word; hex, floats, units', () => {
    const r = highlight('a1 = 0xff + 3.14e-2 + .5 + x2y', 'js');
    expect(of(r, 'num')).toEqual(['0xff', '3.14e-2', '.5']);
    expect(highlight('width: 16px; color: #e69373;', 'css').filter((x) => x.t === 'num').map((x) => x.s)).toEqual(['16px', '#e69373']);
  });

  it('Python: def, decorators, triple strings, hash comments, classes', () => {
    const code = '@app.route("/")\ndef index(n: int) -> str:\n    """doc\n    more"""\n    return f"{n}"  # ответ\nclass Foo(Base):\n    pass';
    const r = highlight(code, 'python');
    expect(join(r)).toBe(code);
    expect(of(r, 'fn')).toEqual(['@app', 'route', 'index']);
    expect(of(r, 'kw')).toEqual(['def', 'return', 'class', 'pass']);
    expect(of(r, 'type')).toEqual(['int', 'str', 'Foo', 'Base']);
    expect(of(r, 'str')).toEqual(['"/"', '"""doc\n    more"""', '"{n}"']);
    expect(of(r, 'com')).toEqual(['# ответ']);
  });

  it('shell: the first word of each command, variables, keywords; # only after a space', () => {
    const code = 'cd /c/repo && npm run typecheck | tail -5\nFOO=1 npm test  # тесты\nif grep -q x "$F"; then echo "${HOME}" $#; fi\necho a#b';
    const r = highlight(code, 'bash');
    expect(join(r)).toBe(code);
    expect(of(r, 'fn')).toEqual(['cd', 'npm', 'tail', 'npm', 'grep', 'echo', 'echo']);
    expect(of(r, 'kw')).toEqual(['if', 'then', 'fi']);
    expect(of(r, 'type')).toEqual(['$#']);
    expect(of(r, 'str')).toEqual(['"$F"', '"${HOME}"']);
    expect(of(r, 'com')).toEqual(['# тесты']);
  });

  it('PowerShell: cmdlets, variables, keywords in any case', () => {
    const r = highlight('Get-ChildItem -Path $env:TEMP | Where-Object { $_.Length -gt 0 }\nForEach ($x in $list) { Write-Host $x }', 'powershell');
    expect(of(r, 'fn')).toEqual(['Get-ChildItem', 'Where-Object', 'Write-Host']);
    expect(of(r, 'type')).toEqual(['$env:TEMP', '$_', '$x', '$list', '$x']);
    expect(of(r, 'kw')).toEqual(['ForEach', 'in']);
  });

  it('JSON: keys apart from values', () => {
    const r = highlight('{ "name": "qed", "n": 3, "on": true, "x": null }', 'json');
    expect(of(r, 'type')).toEqual(['"name"', '"n"', '"on"', '"x"']);
    expect(of(r, 'str')).toEqual(['"qed"']);
    expect(of(r, 'num')).toEqual(['3']);
    expect(of(r, 'kw')).toEqual(['true', 'null']);
  });

  it('YAML: keys at the line start, list items, comments; a colon in a value is not a key', () => {
    const r = highlight('on:\n  push:\njobs:\n  - name: build  # сборка\n    run: npm test\n    url: http://x', 'yml');
    expect(of(r, 'type')).toEqual(['on', 'push', 'jobs', 'name', 'run', 'url']);
    expect(of(r, 'com')).toEqual(['# сборка']);
  });

  it('CSS: properties in braces, at-rules, !important; a selector is not a property', () => {
    const r = highlight('@media (max-width: 600px) {\n  a:hover { color: var(--x) !important; --fs-13: 14px; }\n}', 'css');
    expect(of(r, 'kw')).toEqual(['@media', 'important']);
    expect(of(r, 'type')).toEqual(['color', '--fs-13']);
    expect(of(r, 'fn')).toEqual(['var']);
  });

  it('SQL: keywords in any case, -- comments', () => {
    const r = highlight("SELECT id, count(*) FROM tasks WHERE title = 'a' -- все\norder by id", 'sql');
    expect(of(r, 'kw')).toEqual(['SELECT', 'FROM', 'WHERE', 'order', 'by']);
    expect(of(r, 'fn')).toEqual(['count']);
    expect(of(r, 'str')).toEqual(["'a'"]);
    expect(of(r, 'com')).toEqual(['-- все']);
  });

  it("Rust: a lifetime is not a string, a char is; macros are functions", () => {
    const r = highlight("fn f<'a>(s: &'a str) -> char { println!(\"{}\", s); 'x' }", 'rust');
    expect(of(r, 'str')).toEqual(['"{}"', "'x'"]);
    expect(of(r, 'fn')).toEqual(['f', 'println']);
    expect(of(r, 'type')).toEqual(['str', 'char']);
  });

  it('C: #include is a keyword, a char literal a string', () => {
    const r = highlight("#include <stdio.h>\nint main(void) { char c = '\\n'; return 0; }", 'c');
    expect(of(r, 'kw')).toEqual(['#include', 'return']);
    expect(of(r, 'type')).toEqual(['int', 'void', 'char']);
    expect(of(r, 'str')).toEqual(["'\\n'"]);
  });

  it('markup: tags, attributes, values, comments', () => {
    const code = '<!-- шапка -->\n<div class="a" hidden>\n  <a href=\'/x\'>T-157</a>\n</div>';
    const r = highlight(code, 'html');
    expect(join(r)).toBe(code);
    expect(of(r, 'com')).toEqual(['<!-- шапка -->']);
    expect(of(r, 'kw')).toEqual(['div', 'a', 'a', 'div']);
    expect(of(r, 'type')).toEqual(['class', 'hidden', 'href']);
    expect(of(r, 'str')).toEqual(['"a"', "'/x'"]);
  });

  it('unknown or missing language, too long a block — one plain run; empty — nothing', () => {
    expect(highlight('const x = 1', undefined)).toEqual([{ s: 'const x = 1' }]);
    expect(highlight('const x = 1', 'brainfuck')).toEqual([{ s: 'const x = 1' }]);
    expect(highlight('', 'ts')).toEqual([]);
    const long = 'const x = 1;\n'.repeat(Math.ceil(HL_MAX / 13) + 1);
    expect(highlight(long, 'ts')).toEqual([{ s: long }]);
  });

  it('the language is matched in any case', () => {
    expect(of(highlight('const x', 'TypeScript'), 'kw')).toEqual(['const']);
  });

  it('broken input ends: an open comment, an open string, an open tag — text kept whole', () => {
    for (const [code, lang] of [
      ['/* open', 'ts'],
      ['"open', 'json'],
      ["'''open", 'py'],
      ['<div class="x', 'html'],
      ['$', 'bash'],
      ['\\', 'bash'],
      ['#', 'c'],
      ['@', 'ts'],
    ] as const) {
      expect(join(highlight(code, lang))).toBe(code);
    }
  });

  it('a large block is scanned in linear time', () => {
    const code = ('function f(a, b) { return "x" + a /* c */ + 0x1f; } // end\n').repeat(450);
    const t0 = performance.now();
    const r = highlight(code, 'js');
    expect(performance.now() - t0).toBeLessThan(200);
    expect(join(r)).toBe(code);
  });
});
