/**
 * Syntax colours of a code block in the chat («Глина», T-157, ui/design/chat.md §«Шрифт и цвета ролей»). A scanner of its
 * own, not a library: highlight.js or Prism would be a new dependency and their grammars in the bundle, while the chat
 * needs six roles only — keyword, string, number, function, type, comment; the rest of the code stays plain (`--term-fg`).
 *
 * One pass over the text: at each position a few checks in a fixed order (comment, string, variable, number, word), the
 * patterns are sticky and anchored at that position — a long block costs one walk, no pattern can backtrack over the
 * whole text. An unknown language, no language or a block longer than `HL_MAX` — plain text, as before.
 */

export type Tok = 'kw' | 'str' | 'num' | 'fn' | 'type' | 'com';
/** A run of the text: `t` — its role, none — plain. Joined, the runs give the text back unchanged. */
export interface Run {
  t?: Tok;
  s: string;
}

/** Past this a block is drawn plain: a pasted log of 2 МБ in a fence costs nothing to show. */
export const HL_MAX = 30_000;

interface Lang {
  /** line comments */
  line?: readonly string[];
  /** block comments: [open, close] */
  block?: readonly (readonly [string, string])[];
  /** `#` opens a comment: anywhere (Python) or only at a line's start and after a space (shell, YAML — `$#`, `a#b`) */
  hash?: 'any' | 'space';
  /** quote characters of strings */
  quotes: string;
  /** quotes whose strings run over line ends (a template literal, a shell string); the others end at the line */
  multi?: string;
  /** `"""` / `'''` (Python) */
  triple?: boolean;
  /** `'` is a character ('x', '\n'), not a string: elsewhere it is a lifetime (Rust) or a stray mark */
  charQuote?: boolean;
  /** backslash escapes inside strings */
  escapes?: boolean;
  kw: ReadonlySet<string>;
  types?: ReadonlySet<string>;
  /** CamelCase words (with a small letter in them — not `RETRY_MS`) are types */
  caps?: boolean;
  /** keywords in any case (SQL, PowerShell) */
  caseless?: boolean;
  /** the identifier: sticky, anchored at the position */
  word: RegExp;
  /** `$name`, `${…}`, `$env:PATH` are variables → the type colour */
  vars?: boolean;
  /** the first word of a command is a function (shell): after a line start, `|`, `;`, `&`, `(`, a keyword like `then` */
  commands?: boolean;
  /** keys: a JSON string before `:`; a word at a line's start before `:` / `=` (YAML, TOML); a property in braces (CSS) */
  keys?: 'json' | 'line' | 'css';
  /** `@name`: a decorator (→ function) or an at-rule (→ keyword) */
  at?: 'fn' | 'kw';
  /** `#fff` is a number (CSS colours) */
  hexColor?: boolean;
  /** `name!(` is a macro → function (Rust) */
  bang?: boolean;
  /** `#include`, `#define` at a line's start → keyword (C, C#) */
  pre?: boolean;
}

const set = (s: string): ReadonlySet<string> => new Set(s.split(/\s+/).filter(Boolean));
const IDENT = /[A-Za-z_$][\w$]*/y;
const IDENT_PLAIN = /[A-Za-z_][\w]*/y;

const JS: Lang = {
  line: ['//'],
  block: [['/*', '*/']],
  quotes: '"\'`',
  multi: '`',
  escapes: true,
  kw: set(`abstract accessor as async await break case catch class const continue debugger declare default delete do else
    enum export extends false finally for from function get if implements import in infer instanceof interface is keyof
    let module namespace new null of override package private protected public readonly return satisfies set static super
    switch this throw true try type typeof undefined var while with yield`),
  types: set('any bigint boolean never number object string symbol unknown void'),
  caps: true,
  word: IDENT,
  at: 'fn',
};

const JSON_: Lang = {
  line: ['//'],
  block: [['/*', '*/']],
  quotes: '"',
  escapes: true,
  kw: set('true false null'),
  word: IDENT_PLAIN,
  keys: 'json',
};

const PY: Lang = {
  hash: 'any',
  quotes: '"\'',
  triple: true,
  escapes: true,
  kw: set(`False None True and as assert async await break case class continue def del elif else except finally for from
    global if import in is lambda match nonlocal not or pass raise return try while with yield`),
  types: set('bool bytearray bytes complex dict float frozenset int list object set str tuple type'),
  caps: true,
  word: IDENT_PLAIN,
  at: 'fn',
};

const SH: Lang = {
  hash: 'space',
  quotes: '"\'`',
  multi: '"\'`',
  escapes: true,
  kw: set(`if then else elif fi for while until do done case esac in function select time return local export readonly
    declare break continue exit`),
  word: /[A-Za-z_][\w.-]*/y,
  vars: true,
  commands: true,
};

const PS: Lang = {
  hash: 'space',
  block: [['<#', '#>']],
  quotes: '"\'',
  multi: '"\'',
  escapes: false,
  kw: set(`begin break catch class continue data default do dynamicparam else elseif end exit filter finally for foreach
    function if in param process return switch throw trap try until using while`),
  caseless: true,
  word: /[A-Za-z_][\w-]*/y,
  vars: true,
  commands: true,
};

const CSS: Lang = {
  block: [['/*', '*/']],
  quotes: '"\'',
  escapes: true,
  kw: set('important'),
  word: /-{0,2}[A-Za-z_][\w-]*/y,
  keys: 'css',
  at: 'kw',
  hexColor: true,
};
const SCSS: Lang = { ...CSS, line: ['//'] };

const SQL: Lang = {
  line: ['--'],
  block: [['/*', '*/']],
  quotes: '\'"`',
  escapes: false,
  kw: set(`add all alter and as asc begin between by case check column commit constraint create cross default delete desc
    distinct drop else end exists foreign from full group having if in index inner insert into is join key left like
    limit not null offset on or order outer primary references returning right rollback select set table then
    transaction union unique update using values view when where with`),
  types: set(`bigint blob bool boolean char date decimal double float int integer json jsonb numeric real serial smallint
    text timestamp timestamptz uuid varchar`),
  caseless: true,
  word: IDENT_PLAIN,
};

const GO: Lang = {
  line: ['//'],
  block: [['/*', '*/']],
  quotes: '"`',
  multi: '`',
  charQuote: true,
  escapes: true,
  kw: set(`break case chan const continue default defer else fallthrough false for func go goto if import interface iota
    map nil package range return select struct switch true type var`),
  types: set(`any bool byte complex128 complex64 error float32 float64 int int16 int32 int64 int8 rune string uint uint16
    uint32 uint64 uint8 uintptr`),
  caps: true,
  word: IDENT_PLAIN,
};

const RUST: Lang = {
  line: ['//'],
  block: [['/*', '*/']],
  quotes: '"',
  multi: '"',
  charQuote: true,
  escapes: true,
  kw: set(`as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut
    pub ref return self Self static struct super trait true type unsafe use where while`),
  types: set('bool char f32 f64 i128 i16 i32 i64 i8 isize str u128 u16 u32 u64 u8 usize'),
  caps: true,
  word: IDENT_PLAIN,
  bang: true,
};

/** C, C++, C#, Java, Kotlin, Swift, Dart, Scala: one set of their common words — a word the others use as a name
 *  (`value`, `get`, `object`) is left out, so it is never painted wrong. */
const CLIKE: Lang = {
  line: ['//'],
  block: [['/*', '*/']],
  quotes: '"',
  charQuote: true,
  escapes: true,
  kw: set(`abstract async await break case catch class const continue default delete do else enum explicit export extends
    extern false final finally for fun func goto guard if implements import inline instanceof interface internal is
    let namespace new nil null nullptr operator override package private protected public readonly return sealed sizeof
    static struct super switch template this throw throws true try typedef typename union using val var virtual volatile
    when where while yield`),
  types: set('bool boolean byte char double float int long short signed string uint ulong unsigned ushort void'),
  caps: true,
  word: IDENT_PLAIN,
  at: 'fn',
  pre: true,
};

const YAML: Lang = {
  hash: 'space',
  quotes: '"\'',
  escapes: true,
  kw: set('true false null yes no on off'),
  word: /[A-Za-z_][\w.-]*/y,
  keys: 'line',
};

const TOML: Lang = {
  hash: 'space',
  line: [';'],
  quotes: '"\'',
  escapes: true,
  kw: set('true false'),
  word: /[A-Za-z_][\w.-]*/y,
  keys: 'line',
};

const MARKUP = 'markup';

const LANGS: Record<string, Lang | typeof MARKUP> = {};
const alias = (lang: Lang | typeof MARKUP, names: string) => {
  for (const n of names.split(' ')) LANGS[n] = lang;
};
alias(JS, 'js javascript jsx mjs cjs ts typescript tsx mts cts');
alias(JSON_, 'json jsonc json5');
alias(PY, 'py python python3');
alias(SH, 'sh bash shell zsh shellscript');
alias(PS, 'ps1 powershell pwsh');
alias(CSS, 'css');
alias(SCSS, 'scss less');
alias(SQL, 'sql pgsql postgres postgresql mysql sqlite');
alias(GO, 'go golang');
alias(RUST, 'rs rust');
alias(CLIKE, 'c h cpp c++ cc cxx hpp cs csharp c# java kotlin kt kts swift dart scala');
alias(YAML, 'yaml yml');
alias(TOML, 'toml ini cfg conf properties env dotenv');
alias(MARKUP, 'html htm xhtml xml svg vue svelte xaml plist csproj');

const NUM = /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?|\.\d[\d_]*(?:[eE][+-]?\d+)?)[A-Za-z%]*/y;
const HEX = /#[\da-fA-F]{3,8}\b/y;
const CHAR = /'(?:\\(?:u\{[\da-fA-F]{1,6}\}|x[\da-fA-F]{2}|.)|[^\\'\n])'/y;
const VAR = /\$(?:\{[^}\n]*\}|[A-Za-z_]\w*(?::[A-Za-z_]\w*)?|[0-9#?@*!$-])/y;
/** CamelCase with a small letter in it: `Socket`, `HTTPServer` — not `RETRY_MS`, `ID` */
const CAMEL = /^[A-Z](?=[\w$]*[a-z])[\w$]*$/;
/** after these a shell word is again the name of a command (after `function` — the name of the one being defined) */
const CMD_AFTER = set('if then else elif do while until time exec sudo command function');
/** after these a CamelCase word is the type being made or declared, even before `(`: `new Map()`, `class Foo(Base)` */
const TYPE_AFTER = set('new class struct interface enum trait impl extends implements');
/** after these a word is the function being defined, even before `<T>(`: `fn f<'a>(…)`, `function g<T>(…)` */
const FN_AFTER = set('fn func fun def function');
const WORD_CHAR = /[\w$]/;

const at = (re: RegExp, text: string, i: number): string | null => {
  re.lastIndex = i;
  const m = re.exec(text);
  return m ? m[0] : null;
};

/** The next character after `i` that is not a space or a tab. */
function nextChar(text: string, i: number): string {
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  return text[i] ?? '';
}

class Out {
  runs: Run[] = [];
  private plain = '';
  push(t: Tok | undefined, s: string) {
    if (!s) return;
    if (!t) {
      this.plain += s;
      return;
    }
    if (this.plain) this.runs.push({ s: this.plain });
    this.plain = '';
    const last = this.runs[this.runs.length - 1];
    if (last && last.t === t) last.s += s;
    else this.runs.push({ t, s });
  }
  end(): Run[] {
    if (this.plain) this.runs.push({ s: this.plain });
    this.plain = '';
    return this.runs;
  }
}

/** The end of a string that starts at `i` with `q` (exclusive); unterminated — the line's end, or the text's for `multi`. */
function stringEnd(text: string, i: number, q: string, L: Lang): number {
  const n = text.length;
  if (L.triple && text.startsWith(q + q + q, i)) {
    const close = text.indexOf(q + q + q, i + 3);
    return close < 0 ? n : close + 3;
  }
  const multi = L.multi?.includes(q) ?? false;
  let j = i + 1;
  while (j < n) {
    const ch = text[j];
    if (ch === '\\' && L.escapes) {
      j += 2;
      continue;
    }
    if (ch === q) return j + 1;
    if (ch === '\n' && !multi) return j;
    j++;
  }
  return n;
}

/** Only spaces (and, for a YAML / TOML key, list dashes) since the line's start. */
function atLineStart(text: string, i: number, dashes: boolean): boolean {
  for (let k = i - 1; k >= 0; k--) {
    const ch = text[k];
    if (ch === '\n') return true;
    if (ch !== ' ' && ch !== '\t' && !(dashes && ch === '-')) return false;
  }
  return true;
}

function scan(text: string, L: Lang): Run[] {
  const out = new Out();
  const n = text.length;
  let i = 0;
  let cmd = true; // shell: the next word names a command
  let assign = false; // shell: `X=1 npm test` — after the assignment's space a command again
  let depth = 0; // CSS: inside braces
  let prev = ''; // the last word: `new Foo(` is a type
  while (i < n) {
    const c = text[i]!;

    // comments
    const lineStart = i === 0 || text[i - 1] === '\n';
    let com = -1;
    if (L.block)
      for (const [open, close] of L.block)
        if (text.startsWith(open, i)) {
          const e = text.indexOf(close, i + open.length);
          com = e < 0 ? n : e + close.length;
          break;
        }
    if (com < 0 && L.line) for (const m of L.line) if (text.startsWith(m, i)) com = lineEnd(text, i);
    if (com < 0 && c === '#' && L.hash && (L.hash === 'any' || lineStart || text[i - 1] === ' ' || text[i - 1] === '\t'))
      com = lineEnd(text, i);
    if (com >= 0) {
      out.push('com', text.slice(i, com));
      i = com;
      continue;
    }

    // strings
    if (c === "'" && L.charQuote) {
      const ch = at(CHAR, text, i);
      out.push(ch ? 'str' : undefined, ch ?? c);
      i += ch ? ch.length : 1;
      cmd = false;
      continue;
    }
    if (L.quotes.includes(c)) {
      const e = stringEnd(text, i, c, L);
      const isKey = L.keys === 'json' && nextChar(text, e) === ':';
      out.push(isKey ? 'type' : 'str', text.slice(i, e));
      i = e;
      cmd = false;
      continue;
    }

    // variables, at-rules and decorators, CSS colours
    if (c === '$' && L.vars) {
      const v = at(VAR, text, i);
      if (v) {
        out.push('type', v);
        i += v.length;
        cmd = false;
        continue;
      }
    }
    if (c === '@' && L.at) {
      const w = at(L.word, text, i + 1);
      if (w) {
        out.push(L.at, '@' + w);
        i += 1 + w.length;
        continue;
      }
    }
    if (c === '#' && L.hexColor) {
      const h = at(HEX, text, i);
      if (h) {
        out.push('num', h);
        i += h.length;
        continue;
      }
    }
    if (c === '#' && L.pre && atLineStart(text, i, false)) {
      const w = at(L.word, text, i + 1);
      if (w) {
        out.push('kw', '#' + w);
        i += 1 + w.length;
        continue;
      }
    }

    // numbers — never in the middle of a word (`a1`, `x2y` are taken whole by the word below)
    if ((c >= '0' && c <= '9') || (c === '.' && /\d/.test(text[i + 1] ?? ''))) {
      if (!(i > 0 && WORD_CHAR.test(text[i - 1]!))) {
        const m = at(NUM, text, i);
        if (m) {
          out.push('num', m);
          i += m.length;
          cmd = false;
          continue;
        }
      }
    }

    // words
    const w = at(L.word, text, i);
    if (w && !(i > 0 && WORD_CHAR.test(text[i - 1]!))) {
      const key = L.caseless ? w.toLowerCase() : w;
      const before = prev;
      prev = key;
      i += w.length;
      if (L.commands && cmd && text[i] === '=') {
        // `X=1 npm test`: the name of a variable, its value next; the command — after the space
        out.push(undefined, w);
        cmd = false;
        assign = true;
        continue;
      }
      const after = nextChar(text, i);
      let t: Tok | undefined;
      if (L.keys === 'line' && (after === ':' || after === '=') && atLineStart(text, i - w.length, true)) t = 'type';
      else if (L.keys === 'css' && depth > 0 && after === ':' && cssProperty(text, i)) t = 'type';
      else if (L.kw.has(key)) t = 'kw';
      else if (L.types?.has(key)) t = 'type';
      else if (L.commands && cmd) t = 'fn';
      else if (!L.commands && FN_AFTER.has(before)) t = 'fn';
      else if (L.bang && after === '!' && /[([{]/.test(nextChar(text, text.indexOf('!', i) + 1))) t = 'fn';
      else if (L.caps && CAMEL.test(w) && (after !== '(' || TYPE_AFTER.has(before))) t = 'type';
      else if (after === '(' && !L.commands) t = 'fn';
      out.push(t, w);
      if (L.commands) cmd = t === 'kw' && CMD_AFTER.has(key);
      continue;
    }

    // the rest: punctuation and spaces, one character
    if (L.commands) {
      if (c === '\\' && text[i + 1] === '\n') {
        out.push(undefined, '\\\n');
        i += 2;
        continue;
      }
      if (c === '\n' || c === '|' || c === ';' || c === '&' || c === '(' || c === '{' || c === '`') {
        cmd = true;
        assign = false;
      } else if (c === ' ' || c === '\t') {
        if (assign) cmd = true;
        assign = false;
      } else if (c !== '!') cmd = false;
    }
    if (c === '{') depth++;
    else if (c === '}') depth = Math.max(0, depth - 1);
    out.push(undefined, c);
    i++;
  }
  return out.end();
}

/** A CSS word before `:` is a property when `;` or `}` comes before `{` (`a:hover {` is a selector, nested in braces of
 *  `@media` or SCSS). The look ahead stops at 400 characters: a long line of `a:b` costs no square of the text. */
function cssProperty(text: string, i: number): boolean {
  const end = Math.min(text.length, i + 400);
  for (let j = i; j < end; j++) {
    const ch = text[j];
    if (ch === '{') return false;
    if (ch === ';' || ch === '}') return true;
  }
  return true;
}

function lineEnd(text: string, i: number): number {
  const e = text.indexOf('\n', i);
  return e < 0 ? text.length : e;
}

const TAG_NAME = /[A-Za-z][\w:.-]*/y;
const ATTR = /[^\s=>/"']+/y;

/** HTML, XML, SVG: tag names → keyword, attributes → type, their values → string, `<!-- … -->` → comment. */
function scanMarkup(text: string): Run[] {
  const out = new Out();
  const n = text.length;
  let i = 0;
  while (i < n) {
    if (text.startsWith('<!--', i)) {
      const e = text.indexOf('-->', i + 4);
      const end = e < 0 ? n : e + 3;
      out.push('com', text.slice(i, end));
      i = end;
      continue;
    }
    const open = text[i] === '<' ? (text[i + 1] === '/' || text[i + 1] === '?' ? 2 : 1) : 0;
    const name = open ? at(TAG_NAME, text, i + open) : null;
    if (!name) {
      out.push(undefined, text[i]!);
      i++;
      continue;
    }
    out.push(undefined, text.slice(i, i + open));
    out.push('kw', name);
    i += open + name.length;
    // inside the tag, up to its `>`
    while (i < n && text[i] !== '>' && text[i] !== '<') {
      const ch = text[i]!;
      if (ch === '"' || ch === "'") {
        const e = text.indexOf(ch, i + 1);
        const end = e < 0 ? n : e + 1;
        out.push('str', text.slice(i, end));
        i = end;
        continue;
      }
      const a = /\s|[=/?]/.test(ch) ? null : at(ATTR, text, i);
      if (a) {
        out.push('type', a);
        i += a.length;
        continue;
      }
      out.push(undefined, ch);
      i++;
    }
  }
  return out.end();
}

/** The runs of a code block in `lang` (the fence's word, any case). Unknown, missing or too long — one plain run. */
export function highlight(text: string, lang: string | undefined): Run[] {
  if (lang === 'log' && text.length <= HL_MAX) {
    const out: Run[] = [];
    let last = 0;
    for (const match of text.matchAll(/\b(?:ERROR|WARN(?:ING)?|INFO|DEBUG|FATAL|(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:[.,]\d+)?)\b/gi)) {
      if (match.index > last) out.push({ s:text.slice(last,match.index) });
      const s = match[0];
      out.push({ s, t:/^(ERROR|FATAL)/i.test(s) ? 'kw' : /^WARN/i.test(s) ? 'num' : /^INFO/i.test(s) ? 'str' : 'com' });
      last = match.index + s.length;
    }
    if (last < text.length) out.push({ s:text.slice(last) });
    return out;
  }
  const L = lang ? LANGS[lang.toLowerCase()] : undefined;
  if (!L || !text || text.length > HL_MAX) return text ? [{ s: text }] : [];
  return L === MARKUP ? scanMarkup(text) : scan(text, L);
}
