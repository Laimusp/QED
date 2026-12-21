/**
 * A small XML reader for the parts of an Office file (T-309): a slide, its layout and master, a theme, a chart. No DOM —
 * the same code runs in the page and in the tests. Element names lose their prefix (`p:sp` → `sp`, `dsp:sp` → `sp`:
 * SmartArt's drawing reads as a slide's shapes); attribute names keep it (`r:id` and `id` live side by side on `p:sldId`).
 * No DTD, no entity of a document's own (a «billion laughs» file expands nothing); a broken tag ends the parse where it is.
 */

export interface XNode {
  /** the local name: `sp`, `off`, `t` */
  name: string;
  /** attributes as written (`r:embed`, `val`) */
  attrs: Record<string, string>;
  children: XNode[];
  /** the text right inside it (a run's `a:t`), entities decoded, spaces kept */
  text: string;
}

const NAMED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** `&lt;` `&#1071;` `&#x42F;` → their letters; an unknown name stays as written. */
export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (all, ref: string) => {
    if (ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    return NAMED[ref] ?? all;
  });
}

function localName(qname: string): string {
  const i = qname.indexOf(':');
  return i < 0 ? qname : qname.slice(i + 1);
}

const ATTR_RE = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

function parseAttrs(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  for (let m = ATTR_RE.exec(src); m; m = ATTR_RE.exec(src)) {
    const name = m[1];
    if (name === 'xmlns' || name.startsWith('xmlns:')) continue;
    out[name] = decodeEntities(m[3] ?? m[4] ?? '');
  }
  return out;
}

/** The document's root element; null — no element at all. Iterative: a deep nesting is no stack overflow. */
export function parseXml(xml: string): XNode | null {
  const root: XNode = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XNode[] = [root];
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    const top = stack[stack.length - 1];
    if (lt < 0) {
      if (stack.length > 1) top.text += decodeEntities(xml.slice(i));
      break;
    }
    if (lt > i && stack.length > 1) top.text += decodeEntities(xml.slice(i, lt));
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (stack.length > 1) top.text += xml.slice(lt + 9, end < 0 ? n : end);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (xml[lt + 1] === '?' || xml[lt + 1] === '!') {
      const end = xml.indexOf('>', lt + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const gt = tagEnd(xml, lt + 1);
    if (gt < 0) break;
    if (xml[lt + 1] === '/') {
      const name = localName(xml.slice(lt + 2, gt).trim());
      // close up to the element of that name (a stray closing tag closes nothing)
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack.length = k;
          break;
        }
      }
      i = gt + 1;
      continue;
    }
    const selfClosing = xml[gt - 1] === '/';
    const body = xml.slice(lt + 1, selfClosing ? gt - 1 : gt);
    const sp = body.search(/[\s]/);
    const qname = sp < 0 ? body : body.slice(0, sp);
    const node: XNode = { name: localName(qname), attrs: sp < 0 ? {} : parseAttrs(body.slice(sp)), children: [], text: '' };
    top.children.push(node);
    if (!selfClosing) stack.push(node);
    i = gt + 1;
  }
  return root.children.find((c) => c.name) ?? null;
}

/** The `>` that ends a tag started at `from`, quotes skipped (`>` may sit inside an attribute's value). */
function tagEnd(xml: string, from: number): number {
  let q = '';
  for (let k = from; k < xml.length; k++) {
    const c = xml[k];
    if (q) {
      if (c === q) q = '';
    } else if (c === '"' || c === "'") q = c;
    else if (c === '>') return k;
  }
  return -1;
}

// ---------- reading a tree ----------------------------------------------------------------------------------------------

/** The first child of that local name. */
export function child(n: XNode | null | undefined, name: string): XNode | null {
  if (!n) return null;
  for (const c of n.children) if (c.name === name) return c;
  return null;
}

/** Every child of that local name. */
export function kids(n: XNode | null | undefined, name: string): XNode[] {
  return n ? n.children.filter((c) => c.name === name) : [];
}

/** A chain of children: `path(sp, 'spPr', 'xfrm', 'off')`. */
export function path(n: XNode | null | undefined, ...names: string[]): XNode | null {
  let cur: XNode | null = n ?? null;
  for (const name of names) {
    cur = child(cur, name);
    if (!cur) return null;
  }
  return cur;
}

/** The first descendant of that local name, depth first. */
export function find(n: XNode | null | undefined, name: string): XNode | null {
  if (!n) return null;
  const todo = [...n.children].reverse();
  while (todo.length) {
    const c = todo.pop() as XNode;
    if (c.name === name) return c;
    for (let k = c.children.length - 1; k >= 0; k--) todo.push(c.children[k]);
  }
  return null;
}

/** An attribute as a number; undefined — none or not a number. */
export function num(n: XNode | null | undefined, attr: string): number | undefined {
  const v = n?.attrs[attr];
  if (v === undefined || v === '') return undefined;
  const x = Number(v);
  return Number.isFinite(x) ? x : undefined;
}

/** An OOXML boolean (`1`, `true`, `on`); undefined — not said. */
export function bool(n: XNode | null | undefined, attr: string): boolean | undefined {
  const v = n?.attrs[attr];
  if (v === undefined) return undefined;
  return v === '1' || v === 'true' || v === 'on';
}

/**
 * `mc:AlternateContent` → the content a reader without the newer features takes: its `mc:Fallback` (a picture of an
 * equation, a plain shape for an ink drawing); none — the first `mc:Choice`.
 */
export function alternate(n: XNode): XNode[] {
  const fb = child(n, 'Fallback') ?? child(n, 'Choice');
  return fb ? fb.children : [];
}
