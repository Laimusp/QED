/**
 * Minimal markdown parser for task bodies and decision records (SPEC §«Карточка задачи»/§«Запись решения» subset).
 * Pure: returns a block tree, rendering (and escaping) is done by React.
 * Supported: headings #..####, paragraphs, bullet/numbered lists, checkboxes, fenced code, horizontal rule,
 * inline `code`, **bold**, links (`http(s)` only: bare URLs and [text](url)), task/record numbers (T-NNN, D-…).
 * A line stays a line: adjacent lines of a paragraph are kept apart (notes, evidence, «отвергнута / опровергло бы»
 * are written one fact per line). Line marks: a leading «отвергнута:» / «опровергло бы:» is a bold label;
 * `test:` / `code:` / `doc:` makes an evidence line. HTML comments are dropped, raw HTML is text.
 * `rich` — Claude's text in the chat (T-053): GFM tables, `>` quotes, nested list items, the fence's language,
 * `*em*` / `_em_` / `~~del~~`, headings down to `######`, `[text](not http)` — the text with its address in the tooltip
 * (Claude links files: `[app.ts](src/app.ts#L42)`); no evidence lines and labels (those are QED's record marks).
 * `<br>` there is a line break (GFM puts them in table cells); a line of nothing but `<br>` is a blank line (T-069).
 * Without it the tree is exactly as before.
 */
import { EVIDENCE_LABEL } from '@shared/labels';
import type { EvidenceType } from '@shared/schema';

export type Inline =
  | { t: 'text'; s: string }
  | { t: 'code'; s: string }
  | { t: 'b'; s: string }
  /** `rich`: *italic* / _italic_ */
  | { t: 'em'; s: string }
  /** `rich`: ~~struck out~~ */
  | { t: 'del'; s: string }
  /** leading «отвергнута:» / «опровергло бы:» of a line (bold, quieter than a heading) */
  | { t: 'label'; s: string }
  /** `href` is always http(s); `s` is the visible text */
  | { t: 'link'; s: string; href: string; image?: boolean }
  /** `rich`: `[text](a file, another scheme)` — never a link: the text, the address in `title` */
  | { t: 'path'; s: string; title: string }
  /** task or record number: T-NNN, D-YYYY-MM-DD-TNNN[-n] */
  | { t: 'ref'; id: string }
  /** `rich`: `<br>` inside a line — never at its start or end, never two in a row */
  | { t: 'br' };

/** One source line. `ev` — evidence line: `inline` is the content after the `test:` / `code:` / `doc:` prefix. */
export interface Line {
  inline: Inline[];
  ev?: EvidenceType;
}

export interface ListItem {
  srcLine?: number;
  /** null = plain item; true/false = checkbox state */
  check: boolean | null;
  /** the item's own line, then its indented continuation lines */
  lines: Line[];
  /** `rich`: what is indented under the item besides plain lines — a nested list, a code block, a quote */
  sub?: Block[];
}

export type TableAlign = 'left' | 'center' | 'right' | null;

export type Block =
  | { t: 'h'; level: 1 | 2 | 3 | 4; inline: Inline[]; srcLine?: number }
  | { t: 'p'; lines: Line[] }
  /** `start` (`rich`): the number of the first item when it is not 1 — a list broken by a code block goes on counting */
  | { t: 'list'; ordered: boolean; items: ListItem[]; start?: number }
  /** `lang` (`rich`): the fence's info word (```ts) */
  | { t: 'code'; text: string; lang?: string }
  | { t: 'hr' }
  /** `rich`: a GFM table; every row has as many cells as the head */
  | { t: 'table'; align: TableAlign[]; head: Inline[][]; rows: Inline[][][] }
  /** `rich`: `>` lines, their content parsed as blocks */
  | { t: 'quote'; blocks: Block[] };

export interface ParseOptions {
  /** drop headings with nothing under them and list items without text (the `qed new` skeleton: `- [ ]`) */
  hideEmpty?: boolean;
  /** Claude's markdown in the chat: tables, quotes, nested lists, italics (see the file header) */
  rich?: boolean;
}

const HEADING_RE = /^(#{1,4})\s+(.*?)\s*#*\s*$/;
const H2_RE = /^##\s+(.+?)\s*#*\s*$/;
const BULLET_RE = /^\s{0,3}[-*+]\s+(?:\[([ xX])\](?:\s+|$))?(.*)$/;
const NUMBER_RE = /^\s{0,3}\d{1,3}[.)]\s+(.*)$/;
const HR_RE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;

/*
 * No lookbehind (`(?<!…)`) in any regex of the UI (T-216): Safari before 16.4 (iOS 16.0–16.3) cannot parse it, and a
 * regex literal it cannot parse is a SyntaxError of the whole bundle — the board stays a blank page. What a lookbehind
 * would check is the character before the match: `glued(s, i, …)` checks it in code.
 */

/**
 * A number standing on its own: not glued to a word (`XT-001`, `задачаT-001`), not a path segment
 * (`qed/T-042`, `T-001.md`) and not the head of a longer token (`T-001-2`, `T-0012a`). Sticky: matched at `lastIndex`;
 * the character before it must not be one of `REF_GLUE_RE`.
 */
const REF_RE = /(?:D-\d{4}-\d{2}-\d{2}-T\d{3,}(?:-\d+)?|T-\d{3,})(?![\p{L}\p{N}_\/\\]|[.-][\p{L}\p{N}])/uy;
const REF_GLUE_RE = /^[\p{L}\p{N}_\/\\.-]$/u;
/** Bare URL not glued to a word (the character before it is not one of `URL_GLUE_RE`); trailing punctuation is cut by `trimUrl`. Sticky. */
const URL_RE = /https?:\/\/[^\s<>"«»`]+/iuy;
const URL_GLUE_RE = /^[\p{L}\p{N}]$/u;
/** The only link targets: http(s) with a host. `javascript:`, `data:`, relative paths stay text. */
const HTTP_RE = /^https?:\/\/[^\s/?#]/i;
const LABEL_RE = /^(?:отвергнута|опровергло бы):/iu;
/** `<br>`, `<br/>`, `<br />`, `</br>` in any case. Sticky. */
const BR_RE = /<\/?br\s*\/?>/iy;
/** a line of nothing but `<br>`: Claude's blank line (T-069 — once a whole text block was a lone `<br>`) */
const BR_LINE_RE = /^\s*(?:<\/?br\s*\/?>\s*)+$/i;
/** Evidence prefixes are the machine keys of SPEC §«Запись решения» (`EVIDENCE_LABEL` holds exactly those). */
const EVIDENCE_LINE_RE = new RegExp(`^(${Object.keys(EVIDENCE_LABEL).join('|')}):\\s*(\\S.*)$`, 'u');

export function stripHtmlComments(src: string): string {
  return src.replace(/<!--[\s\S]*?-->/g, '');
}

/** blanks, `<br>` and HTML comments: the `rich` tree of such a text is empty */
const BLANK_RICH_RE = /^(?:\s|<\/?br\s*\/?>|<!--[\s\S]*?-->)*$/i;

/** Claude's text with nothing to read in the chat — no entry of its own in the feed (T-069: a text block of one `<br>`). */
export function blankRichText(src: string): boolean {
  return BLANK_RICH_RE.test(src);
}

function matchAt(re: RegExp, s: string, i: number): string | null {
  re.lastIndex = i;
  const m = re.exec(s);
  return m ? m[0] : null;
}

/** The character (a whole code point: a surrogate pair counts as one) right before `i` is one of `glue`. */
function glued(s: string, i: number, glue: RegExp): boolean {
  if (i <= 0) return false;
  const low = s.charCodeAt(i - 1);
  const pair = i >= 2 && low >= 0xdc00 && low <= 0xdfff && s.charCodeAt(i - 2) >= 0xd800 && s.charCodeAt(i - 2) <= 0xdbff;
  return glue.test(s.slice(pair ? i - 2 : i - 1, i));
}

const count = (s: string, ch: string) => s.split(ch).length - 1;

/** GFM autolink rule: trailing punctuation is not part of the URL; a closing bracket stays when it is balanced. */
function trimUrl(url: string): string {
  let u = url;
  for (;;) {
    const last = u[u.length - 1] ?? '';
    if (/[.,;:!?'*_~]/.test(last)) u = u.slice(0, -1);
    else if (last === ')' && count(u, '(') < count(u, ')')) u = u.slice(0, -1);
    else if (last === ']' && count(u, '[') < count(u, ']')) u = u.slice(0, -1);
    else return u;
  }
}

/** `[text](url)` at `i` with an http(s) destination; other schemes, spaces in the url, unclosed brackets → null. */
function mdLinkAt(s: string, i: number): { text: string; href: string; end: number } | null {
  const parts = mdLinkParts(s, i);
  return parts && HTTP_RE.test(parts.href) ? parts : null;
}

/** `[text](destination)` at `i`, any destination without spaces (brackets balanced); null — not such a link. */
function mdLinkParts(s: string, i: number): { text: string; href: string; end: number } | null {
  const close = s.indexOf(']', i + 1);
  if (close <= i + 1 || s[close + 1] !== '(') return null;
  const text = s.slice(i + 1, close);
  if (text.includes('[')) return null;
  let depth = 0;
  for (let j = close + 2; j < s.length; j++) {
    const c = s[j];
    if (/\s/.test(c)) return null;
    if (c === '(') depth++;
    else if (c === ')') {
      if (depth > 0) {
        depth--;
        continue;
      }
      const href = s.slice(close + 2, j);
      return href ? { text, href, end: j + 1 } : null;
    }
  }
  return null;
}

const isWordChar = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);

/**
 * `rich`: an italic or struck-out run at `i` — `*em*`, `_em_` (not inside a word: `snake_case` stays), `~~del~~`.
 * The mark hugs its text on both sides (`2 * 3 * 4` is no italic). null — no such run here.
 */
function emphasisAt(s: string, i: number): { mark: Inline; end: number } | null {
  const ch = s[i];
  if (ch === '~' && s[i + 1] === '~') {
    const end = s.indexOf('~~', i + 2);
    if (end > i + 2 && !/\s/.test(s[i + 2]) && !/\s/.test(s[end - 1])) return { mark: { t: 'del', s: s.slice(i + 2, end) }, end: end + 2 };
    return null;
  }
  if (ch !== '*' && ch !== '_') return null;
  if (s[i + 1] === ch || !s[i + 1] || /\s/.test(s[i + 1])) return null;
  if (ch === '_' && isWordChar(s[i - 1])) return null;
  for (let j = i + 2; j < s.length; j++) {
    if (s[j] !== ch || s[j + 1] === ch || s[j - 1] === ch) continue;
    if (/\s/.test(s[j - 1])) continue;
    if (ch === '_' && isWordChar(s[j + 1])) continue;
    const inner = s.slice(i + 1, j);
    // a run of signs is no italic text (`src/**/*.ts` outside backticks)
    if (!/[\p{L}\p{N}]/u.test(inner)) return null;
    return { mark: { t: 'em', s: inner }, end: j + 1 };
  }
  return null;
}

/**
 * Inline marks of one line. `urlsOnly` — evidence content: commands and paths stay literal
 * (`src/**` is not bold, backticks are not code), only http(s) URLs become links. `rich` — Claude's text: italics,
 * strike-through, `***bold***`, `![picture](url)` as a link to it, `<br>` as a break (spaces around it dropped).
 */
export function parseInline(s: string, urlsOnly = false, rich = false, note = false): Inline[] {
  const out: Inline[] = [];
  let text = '';
  const flush = () => {
    if (text) out.push({ t: 'text', s: text });
    text = '';
  };
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (!urlsOnly) {
      if (ch === '`') {
        const end = s.indexOf('`', i + 1);
        if (end > i + 1) {
          flush();
          out.push({ t: 'code', s: s.slice(i + 1, end) });
          i = end + 1;
          continue;
        }
      }
      if (rich && ch === '<') {
        const br = matchAt(BR_RE, s, i);
        if (br) {
          text = text.trimEnd();
          flush();
          if (out.length && out[out.length - 1].t !== 'br') out.push({ t: 'br' });
          i += br.length;
          while (s[i] === ' ' || s[i] === '\t') i++;
          continue;
        }
      }
      if (rich && ch === '*' && s.startsWith('***', i)) {
        const end = s.indexOf('***', i + 3);
        if (end > i + 3) {
          flush();
          out.push({ t: 'b', s: s.slice(i + 3, end) });
          i = end + 3;
          continue;
        }
      }
      if (rich && (ch === '[' || (ch === '!' && s[i + 1] === '['))) {
        // a picture is a link to it; a link to a file (or any other scheme) is its text, the address in the tooltip
        const link = mdLinkParts(s, ch === '!' ? i + 1 : i);
        if (link) {
          flush();
          const text = link.text || link.href;
          out.push(HTTP_RE.test(link.href) ? { t: 'link', s: text, href: link.href, ...(note && ch === '!' ? { image: true } : {}) } : { t: 'path', s: text, title: link.href });
          i = link.end;
          continue;
        }
      }
      if (ch === '*' && s[i + 1] === '*') {
        const end = s.indexOf('**', i + 2);
        if (end > i + 2) {
          flush();
          out.push({ t: 'b', s: s.slice(i + 2, end) });
          i = end + 2;
          continue;
        }
      }
      if (rich && (ch === '*' || ch === '_' || ch === '~')) {
        const em = emphasisAt(s, i);
        if (em) {
          flush();
          out.push(em.mark);
          i = em.end;
          continue;
        }
      }
      if (ch === '[') {
        const link = mdLinkAt(s, i);
        if (link) {
          flush();
          out.push({ t: 'link', s: link.text, href: link.href });
          i = link.end;
          continue;
        }
      }
      if ((ch === 'T' || ch === 'D') && !glued(s, i, REF_GLUE_RE)) {
        const id = matchAt(REF_RE, s, i);
        if (id) {
          flush();
          out.push({ t: 'ref', id });
          i += id.length;
          continue;
        }
      }
    }
    if ((ch === 'h' || ch === 'H') && !glued(s, i, URL_GLUE_RE)) {
      const raw = matchAt(URL_RE, s, i);
      const url = raw ? trimUrl(raw) : '';
      if (url && HTTP_RE.test(url)) {
        flush();
        out.push({ t: 'link', s: url, href: url });
        i += url.length;
        continue;
      }
    }
    text += ch;
    i++;
  }
  flush();
  if (out[out.length - 1]?.t === 'br') out.pop();
  return out;
}

/** One trimmed source line: evidence line, labelled line or plain inline text. */
export function parseLine(s: string): Line {
  const ev = EVIDENCE_LINE_RE.exec(s);
  if (ev) return { ev: ev[1] as EvidenceType, inline: parseInline(ev[2], true) };
  const label = LABEL_RE.exec(s);
  if (label) return { inline: [{ t: 'label', s: label[0] }, ...parseInline(s.slice(label[0].length))] };
  return { inline: parseInline(s) };
}

const lineEmpty = (l: Line) => l.inline.every((x) => x.t === 'text' && !x.s.trim());

/** `hideEmpty`: list items without text, blank code blocks, then headings whose section has nothing left. */
function dropEmpty(blocks: Block[]): Block[] {
  const kept: Block[] = [];
  for (const b of blocks) {
    if (b.t === 'list') {
      const items = b.items.filter((it) => !it.lines.every(lineEmpty));
      if (items.length) kept.push(items.length === b.items.length ? b : { ...b, items });
    } else if (b.t !== 'code' || b.text.trim()) kept.push(b);
  }
  // a heading lives while something other than headings and rules stands before the next heading of its level or higher
  return kept.filter((b, i) => {
    if (b.t !== 'h') return true;
    for (let j = i + 1; j < kept.length; j++) {
      const n = kept[j];
      if (n.t === 'h') {
        if (n.level <= b.level) return false;
      } else if (n.t !== 'hr') return true;
    }
    return false;
  });
}

// ---------- rich: Claude's markdown in the chat ---------------------------------------------------------

const RICH_HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RICH_NUMBER_RE = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
/** a GFM delimiter row: `| --- | :-: | --: |` (at least one pipe — a bare `---` is a rule) */
const DELIM_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const INDENTED_RE = /^\s{2,}\S/;

/** Cells of a table row: pipes inside backticks and `\|` do not split; the outer pipes are optional. */
export function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  let tick = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (c === '`') {
      tick = !tick;
      cur += c;
    } else if (c === '|' && !tick) {
      cells.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

function alignOf(cell: string): TableAlign {
  const l = cell.startsWith(':');
  const r = cell.endsWith(':');
  return l && r ? 'center' : r ? 'right' : l ? 'left' : null;
}



const leading = (s: string) => s.length - s.trimStart().length;

interface OpenItem {
  item: ListItem;
  /** where the item's text starts: `- ` → 2, `10. ` → 4; indented lines lose up to this many spaces */
  indent: number;
  /** what is indented under it, dedented */
  buf: string[];
}

/** Indented lines under an item: plain lines stay its own lines (as without `rich`), anything else becomes `sub`. */
function closeItem({ item, buf }: OpenItem): ListItem {
  while (buf.length && !buf[buf.length - 1].trim()) buf.pop();
  if (!buf.length) return item;
  const sub = richBlocks(buf, item.srcLine === undefined ? undefined : item.srcLine + 1);
  if (sub.length === 1 && sub[0].t === 'p') {
    const more = sub[0].lines;
    return { ...item, lines: item.lines.length === 1 && lineEmpty(item.lines[0]) ? more : [...item.lines, ...more] };
  }
  return sub.length ? { ...item, sub } : item;
}

/** Preserve line positions in a file without putting its contents in the chat cache. */
export function parseNote(src: string) {
  const clean = src.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, m => m.replace(/[^\n]/g, ''));
  return richBlocks(clean.split('\n'), 0);
}

function richBlocks(lines: string[], base?: number): Block[] {
  const source = (i: number) => base === undefined ? {} : { srcLine: base + i };
  const inline = (s: string) => parseInline(s,false,true,base !== undefined);
  const noteLine = (s: string) => ({ inline: inline(s) });
  const blocks: Block[] = [];
  let para: Line[] = [];
  let list: { ordered: boolean; start: number; items: OpenItem[] } | null = null;
  const flushPara = () => {
    if (para.length) blocks.push({ t: 'p', lines: para });
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    const items = list.items.map(closeItem);
    blocks.push(list.ordered && list.start !== 1 ? { t: 'list', ordered: true, items, start: list.start } : { t: 'list', ordered: list.ordered, items });
    list = null;
  };
  /** a line that starts an item of the open list's kind (a blank line between items keeps one loose list) */
  const sameKind = (raw: string, ordered: boolean) => (ordered ? RICH_NUMBER_RE.test(raw) : BULLET_RE.test(raw));

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (list) {
      const last: OpenItem = list.items[list.items.length - 1];
      // indented under the last item: its continuation, a nested list, a code block of a step
      if (INDENTED_RE.test(raw)) {
        last.buf.push(raw.slice(Math.min(last.indent, leading(raw))));
        continue;
      }
      if (!raw.trim()) {
        let j = i + 1;
        while (j < lines.length && !lines[j].trim()) j++;
        if (j < lines.length && INDENTED_RE.test(lines[j])) {
          last.buf.push('');
          continue;
        }
        if (j < lines.length && sameKind(lines[j], list.ordered)) {
          i = j - 1;
          continue;
        }
        flushList();
        continue;
      }
    }
    const fm = FENCE_RE.exec(raw);
    if (fm) {
      flushPara();
      flushList();
      const marker = fm[1];
      const lang = raw.trim().slice(marker.length).trim().split(/\s+/)[0];
      const body: string[] = [];
      let j = i + 1;
      while (j < lines.length && !(FENCE_RE.test(lines[j]) && lines[j].trim().startsWith(marker))) body.push(lines[j++]);
      blocks.push(lang ? { t: 'code', text: body.join('\n'), lang } : { t: 'code', text: body.join('\n') });
      i = j;
      continue;
    }
    const line = raw.replace(/\s+$/, '');
    if (!line.trim() || BR_LINE_RE.test(line)) {
      flushPara();
      continue;
    }
    const h = RICH_HEADING_RE.exec(line);
    if (h) {
      flushPara();
      flushList();
      blocks.push({ t: 'h', ...source(i), level: Math.min(4, h[1].length) as 1 | 2 | 3 | 4, inline: inline(h[2]) });
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && lines[i + 1].includes('|') && DELIM_RE.test(lines[i + 1])) {
      const head = splitRow(line);
      const delim = splitRow(lines[i + 1]);
      if (delim.length === head.length) {
        flushPara();
        flushList();
        const rows: Inline[][][] = [];
        let j = i + 2;
        for (; j < lines.length && lines[j].trim() && lines[j].includes('|'); j++) {
          const cells = splitRow(lines[j]);
          rows.push(head.map((_, k) => inline(cells[k] ?? '')));
        }
        blocks.push({ t: 'table', align: delim.map(alignOf), head: head.map(inline), rows });
        i = j - 1;
        continue;
      }
    }
    if (HR_RE.test(line)) {
      flushPara();
      flushList();
      blocks.push({ t: 'hr' });
      continue;
    }
    const q = QUOTE_RE.exec(line);
    if (q) {
      flushPara();
      flushList();
      const body: string[] = [];
      let j = i;
      for (let m = QUOTE_RE.exec(lines[j] ?? ''); m && j < lines.length; m = QUOTE_RE.exec(lines[++j] ?? '')) body.push(m[1]);
      blocks.push({ t: 'quote', blocks: richBlocks(body, base === undefined ? undefined : base + i) });
      i = j - 1;
      continue;
    }
    const b = BULLET_RE.exec(line);
    if (b) {
      flushPara();
      if (!list || list.ordered) {
        flushList();
        list = { ordered: false, start: 1, items: [] };
      }
      list.items.push({ item: { ...source(i), check: b[1] == null ? null : b[1] !== ' ', lines: [noteLine(b[2])] }, indent: Math.max(2, Math.min(line.length - b[2].length, 6)), buf: [] });
      continue;
    }
    const n = RICH_NUMBER_RE.exec(line);
    if (n) {
      flushPara();
      if (!list || !list.ordered) {
        flushList();
        list = { ordered: true, start: Number(n[1]), items: [] };
      }
      list.items.push({ item: { ...source(i), check: null, lines: [noteLine(n[2])] }, indent: Math.max(2, Math.min(line.length - n[2].length, 6)), buf: [] });
      continue;
    }
    flushList();
    para.push(noteLine(line.trim()));
  }
  flushPara();
  flushList();
  return blocks;
}

export function parseMarkdown(src: string, opts: ParseOptions = {}): Block[] {
  if (opts.rich) {
    const blocks = richBlocks(stripHtmlComments(src.replace(/\r\n?/g, '\n')).split('\n'));
    return opts.hideEmpty ? dropEmpty(blocks) : blocks;
  }
  const lines = stripHtmlComments(src.replace(/\r\n?/g, '\n')).split('\n');
  const blocks: Block[] = [];
  let para: Line[] = [];
  let list: { ordered: boolean; items: ListItem[] } | null = null;
  let fence: { marker: string; lines: string[] } | null = null;

  const flushPara = () => {
    if (para.length) blocks.push({ t: 'p', lines: para });
    para = [];
  };
  const flushList = () => {
    if (list) blocks.push({ t: 'list', ordered: list.ordered, items: list.items });
    list = null;
  };

  for (const raw of lines) {
    if (fence) {
      if (FENCE_RE.test(raw) && raw.trim().startsWith(fence.marker[0])) {
        blocks.push({ t: 'code', text: fence.lines.join('\n') });
        fence = null;
      } else fence.lines.push(raw);
      continue;
    }
    const fm = FENCE_RE.exec(raw);
    if (fm) {
      flushPara();
      flushList();
      fence = { marker: fm[1], lines: [] };
      continue;
    }
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    const h = HEADING_RE.exec(line);
    if (h) {
      flushPara();
      flushList();
      blocks.push({ t: 'h', level: h[1].length as 1 | 2 | 3 | 4, inline: parseInline(h[2]) });
      continue;
    }
    if (HR_RE.test(line)) {
      flushPara();
      flushList();
      blocks.push({ t: 'hr' });
      continue;
    }
    const b = BULLET_RE.exec(line);
    if (b) {
      flushPara();
      if (!list || list.ordered) {
        flushList();
        list = { ordered: false, items: [] };
      }
      list.items.push({ check: b[1] == null ? null : b[1] !== ' ', lines: [parseLine(b[2])] });
      continue;
    }
    const n = NUMBER_RE.exec(line);
    if (n) {
      flushPara();
      if (!list || !list.ordered) {
        flushList();
        list = { ordered: true, items: [] };
      }
      list.items.push({ check: null, lines: [parseLine(n[1])] });
      continue;
    }
    // continuation of a list item (indented): its own line inside the item
    if (list && /^\s{2,}\S/.test(raw)) {
      const last = list.items[list.items.length - 1];
      const ln = parseLine(line.trim());
      if (last.lines.length === 1 && lineEmpty(last.lines[0])) last.lines[0] = ln;
      else last.lines.push(ln);
      continue;
    }
    flushList();
    para.push(parseLine(line.trim()));
  }
  if (fence) blocks.push({ t: 'code', text: fence.lines.join('\n') });
  flushPara();
  flushList();
  return opts.hideEmpty ? dropEmpty(blocks) : blocks;
}

/** Plain text of inline marks (a number and a link as their visible text). */
export function inlineText(inline: Inline[]): string {
  return inline.map((x) => (x.t === 'ref' ? x.id : x.t === 'br' ? ' ' : x.s)).join('');
}

function lineText(l: Line): string {
  return l.ev ? `${l.ev}: ${inlineText(l.inline)}` : inlineText(l.inline);
}

/** Plain-text preview: the first line of the first paragraph or list item, headings skipped (for cards/tooltips). */
export function firstTextLine(src: string): string {
  for (const b of parseMarkdown(src)) {
    if (b.t === 'p') return lineText(b.lines[0]);
    if (b.t === 'list' && b.items.length) return lineText(b.items[0].lines[0]);
  }
  return '';
}

// ---------- body sections ---------------------------------------------------------------------

/** `## <title>` section of a task body: its content (comments stripped, trimmed) and the body without that section. */
export function splitSection(body: string, title: string): { found: boolean; content: string; rest: string } {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const want = title.trim().toLowerCase();
  let inFence = false;
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE_RE.test(line)) inFence = !inFence;
    if (inFence) continue;
    const h = H2_RE.exec(line);
    if (!h) continue;
    if (start < 0) {
      if (h[1].trim().toLowerCase() === want) start = i;
    } else {
      end = i;
      break;
    }
  }
  if (start < 0) return { found: false, content: '', rest: body };
  const content = stripHtmlComments(lines.slice(start + 1, end).join('\n')).trim();
  const rest = [...lines.slice(0, start), ...lines.slice(end)].join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { found: true, content, rest };
}

export interface MdSection {
  /** `## ` heading text; null — the text before the first heading */
  title: string | null;
  /** the section without its heading: comments dropped, trimmed ('' = empty section) */
  content: string;
}

/** All `## ` sections of a body in file order. Comments go first, so a heading inside a comment or a fence is not one. */
export function splitSections(body: string): MdSection[] {
  const lines = stripHtmlComments(body.replace(/\r\n?/g, '\n')).split('\n');
  const out: MdSection[] = [];
  let title: string | null = null;
  let buf: string[] = [];
  let inFence = false;
  const flush = () => {
    const content = buf.join('\n').trim();
    if (title !== null || content) out.push({ title, content });
    buf = [];
  };
  for (const line of lines) {
    if (FENCE_RE.test(line)) inFence = !inFence;
    const h = inFence ? null : H2_RE.exec(line);
    if (h) {
      flush();
      title = h[1].trim();
      continue;
    }
    buf.push(line);
  }
  flush();
  return out;
}

const titleKey = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** The section is titled by one of `names` (current title + former ones), case-insensitive. */
export function isSection(s: MdSection, names: readonly string[]): boolean {
  const t = s.title;
  return t !== null && names.some((n) => titleKey(n) === titleKey(t));
}

/**
 * Sections in reading order: the text before the first heading, then `order` (each entry = the current title and
 * its former names; the section is shown under the current one), then the rest in file order — nothing is lost.
 */
export function orderSections(sections: MdSection[], order: readonly (readonly string[])[]): MdSection[] {
  const out = sections.filter((s) => s.title === null);
  const used = new Set<MdSection>(out);
  for (const names of order) {
    for (const s of sections) {
      if (used.has(s) || !isSection(s, names)) continue;
      used.add(s);
      out.push({ title: names[0], content: s.content });
    }
  }
  for (const s of sections) if (!used.has(s)) out.push(s);
  return out;
}

/**
 * A title line as compared with the title: whitespace folded, case dropped, a «…» some tool put after a cut and the
 * marks `qed new` drops from the end of a title («,.;:—–-», core `titleFromText`) gone.
 */
const norm = (s: string) =>
  s
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(?:…|\.\.\.)$/u, '')
    .replace(/[\s,.;:—–-]+$/u, '')
    .toLowerCase();

/**
 * Description of a task = «Задача» section minus the title line (`qed new` writes the whole text there,
 * so a title-only card has a section equal to its title → no description yet).
 * Only a first line that IS the title counts as the title. A longer line the title was cut from (`qed new` keeps
 * 60 chars) is the person's text: a dictated task is often one long line, and dropping it hid the whole text (T-082).
 */
export function taskDescription(body: string, title: string): string {
  const { content } = splitSection(body, 'Задача');
  if (!content) return '';
  const lines = content.split('\n');
  const idx = lines.findIndex((l) => l.trim());
  if (idx < 0) return '';
  const t = norm(title);
  if (!t || norm(lines[idx]) !== t) return content;
  return lines.slice(idx + 1).join('\n').trim();
}
