/**
 * Preparation of an HTML page for the sandboxed `srcDoc` viewer (T-309, T-394):
 * - Base URL (`PAGE_BASE_TAG`): an `about:srcdoc` document without `<base href>` inherits the board's URL as its
 *   fallback base URL, so `<a href="#section">` resolves to `<board URL>#section` and hits `X-Frame-Options: DENY` /
 *   `frame-ancestors 'none'` (blank white screen). Adding `<base href="about:srcdoc">` when the HTML has no own
 *   non-empty `<base … href=…>` fixes fragment resolution even when the page's own CSP disables inline scripts.
 * - Zoom (`PAGE_ZOOM_SNIPPET`, T-309): the page lives in a sandboxed frame (T-299, its own document), so the board's
 *   zoom never reaches it and a pinch or Ctrl + the wheel over it would zoom the whole board instead. A small script
 *   zooms the page itself (CSS `zoom` of its root): two fingers, Ctrl + the wheel, a touchpad's pinch, Ctrl + / − / 0.
 * - Links (`PAGE_LINKS_SNIPPET`, T-394): anchor clicks (`#id`, `#`, `#top`, Cyrillic, percent-encoded) use
 *   `location.replace("about:srcdoc" + hash)` so they scroll inside the iframe, update `:target`/`hashchange`, and
 *   preserve zoom without pushing entries into the parent tab's history (mobile Back still returns straight to the
 *   board, T-122). External `http(s):` links without `target="_blank"` open in a new tab (`noopener,noreferrer`,
 *   escaping the sandbox via `allow-popups-to-escape-sandbox`) instead of loading inside the iframe into a white screen.
 */

/** Base URL injected into `srcDoc` HTML pages that have no own `<base … href=…>` (T-394). */
export const PAGE_BASE_TAG = '<base href="about:srcdoc">';

/** Stops WebKit/Safari `about:srcdoc` from leaking the parent board URL as `Referer` on `<a target="_blank">` links (T-394). */
export const PAGE_REFERRER_META = '<meta name="referrer" content="no-referrer">';

/** The script and the style put into the page for zoom. Plain ES5 of any browser: it runs inside the page, not in the board's bundle. */
export const PAGE_ZOOM_SNIPPET =
  '<style>html{touch-action:pan-x pan-y}</style>' +
  '<script>(function(){var z=1,d0=0,z0=1,el=document.documentElement;' +
  `
  function send(type,value){parent.postMessage({qedViewer:type,value:value},"*");}
  function set(n){
    z=Math.min(5,Math.max(0.25,n));
    if(Math.abs(z-1)<0.01)z=1;
    el.style.zoom=z===1?"":String(z);
    send("zoom",z);
  }
  addEventListener("message",function(e){
    if(e.source!==parent||!e.data||e.data.qedViewer!=="scale")return;
    if(e.data.value===1)set(z*1.1);
    else if(e.data.value===-1)set(z/1.1);
    else if(e.data.value===0)set(1);
  });
  addEventListener("keydown",function(e){
    if(e.isComposing||e.keyCode===229||e.defaultPrevented||e.altKey)return;
    if(e.ctrlKey||e.metaKey){
      if(e.code==="KeyR"&&!e.shiftKey){e.preventDefault();if(!e.repeat)send("reload");}
      return;
    }
    if(e.repeat)return;
    var code=e.code, key=code==="Escape"&&!e.shiftKey?"escape":
      e.shiftKey&&code==="ArrowLeft"?"prev":e.shiftKey&&code==="ArrowRight"?"next":
      (e.shiftKey&&code==="Slash"||e.key==="?")?"help":null;
    if(!key)return;
    if(key==="escape"&&document.querySelector("dialog[open]"))return;
    if(key==="help"&&e.target&&(e.target.isContentEditable||/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)))return;
    // Handlers registered by the page on window itself may still veto this event.
    setTimeout(function(){if(!e.defaultPrevented)send(key);},0);
  });
  var reports=0;
  function report(value){
    if(reports++>=100)return;
    try{send("error",String(value||"Ошибка страницы").slice(0,512));}catch(_){}
  }
  addEventListener("error",function(e){if(e.message)report(e.message);});
  addEventListener("unhandledrejection",function(e){report(e.reason);});
  var log=console.error;
  console.error=function(){
    try{report(Array.prototype.slice.call(arguments,0,4).join(" "));}catch(_){}
    return log.apply(console,arguments);
  };
  ` +
  'function dist(t){return Math.hypot(t[0].clientX-t[1].clientX,t[0].clientY-t[1].clientY);}' +
  'addEventListener("wheel",function(e){if(!e.ctrlKey&&!e.metaKey)return;e.preventDefault();var d=Math.max(-250,Math.min(250,e.deltaMode===1?e.deltaY*16:e.deltaY));set(z*Math.exp(-d*(Math.abs(d)<40?0.01:0.002)));},{passive:false});' +
  'addEventListener("keydown",function(e){if(!(e.ctrlKey||e.metaKey)||e.altKey)return;var k=e.key;if(k==="+"||k==="="){e.preventDefault();set(z*1.1);}else if(k==="-"||k==="_"){e.preventDefault();set(z/1.1);}else if(k==="0"){e.preventDefault();set(1);}});' +
  'addEventListener("touchstart",function(e){if(e.touches.length===2){d0=dist(e.touches);z0=z;}},{passive:true});' +
  'addEventListener("touchmove",function(e){if(e.touches.length===2&&d0>8){e.preventDefault();set(z0*dist(e.touches)/d0);}},{passive:false});' +
  'addEventListener("touchend",function(e){if(e.touches.length<2)d0=0;});' +
  'document.addEventListener("gesturestart",function(e){e.preventDefault();});' +
  '})();</script>';

/**
 * In-iframe link handler (T-394). Runs on `window` in the bubble phase so the page's own `preventDefault()` handlers
 * always win. Plain ES5 without regex lookbehind (Safari 16 compatible).
 */
export const PAGE_LINKS_SNIPPET =
  '<script>(function(){var XL="http://www.w3.org/1999/xlink";' +
  'function findLink(e){var p=e.composedPath?e.composedPath():null;if(p){for(var i=0;i<p.length;i++){var n=p[i];if(n&&n.nodeType===1){var g=n.localName||(n.tagName&&n.tagName.toLowerCase());if((g==="a"||g==="area")&&(n.hasAttribute("href")||(n.hasAttributeNS&&n.hasAttributeNS(XL,"href"))))return n;}}return null;}var t=e.target;while(t&&t.nodeType!==1)t=t.parentNode;return t&&t.closest?t.closest("a[href],area[href]"):null;}' +
  'function goHash(h){try{location.replace("about:srcdoc"+h);return;}catch(_){}var id=h.slice(1),el=null;if(id){var dec=id;try{dec=decodeURIComponent(id);}catch(_){}el=document.getElementById(dec)||document.getElementById(id)||document.getElementsByName(dec)[0]||document.getElementsByName(id)[0];}if(el&&el.scrollIntoView)el.scrollIntoView();else if(!id||id.toLowerCase()==="top")window.scrollTo(0,0);}' +
  'addEventListener("click",function(e){if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;var a=findLink(e);if(!a)return;var raw=a.getAttribute("href");if(raw===null&&a.getAttributeNS)raw=a.getAttributeNS(XL,"href");if(raw===null)return;raw=raw.trim();var tgt=(a.getAttribute("target")||"").trim().toLowerCase();var same=!tgt||tgt==="_self"||tgt==="_parent"||tgt==="_top";var srcdocBase=/^about:srcdoc(?:[#?]|$)/i.test(document.baseURI||"");var hash=null;if(raw.charAt(0)==="#")hash=raw;else if(/^about:srcdoc#/i.test(raw))hash=raw.slice(12);if(hash!==null){if(same||srcdocBase){e.preventDefault();goHash(hash);}return;}var url="";try{url=new URL(raw,document.baseURI).href;}catch(_){if(raw.slice(0,2)==="//"&&raw.length>2&&raw.charAt(2)!=="/")url="https:"+raw;else url=typeof a.href==="string"?a.href:(a.href&&typeof a.href.baseVal==="string"?a.href.baseVal:"");}if(/^https?:\\/\\//i.test(url)){var protoRel=raw.slice(0,2)==="//"&&srcdocBase;if(same||(protoRel&&tgt==="_blank")){e.preventDefault();window.open(url,"_blank","noopener,noreferrer");}return;}if(same&&srcdocBase&&!/^[a-z][a-z0-9+.-]*:/i.test(raw))e.preventDefault();});' +
  '})();</script>';

/** Elements whose inner text is raw/inert and must not be scanned as live `<head>` or `<base>` markup. */
const SKIP_CONTENT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'noscript', 'template']);

interface HtmlTag {
  name: string;
  closing: boolean;
  start: number;
  end: number;
  attrs: Map<string, string>;
}

function isSpace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\uFEFF';
}

function isAsciiAlpha(c: string): boolean {
  const n = c.charCodeAt(0);
  return (n >= 65 && n <= 90) || (n >= 97 && n <= 122);
}

/** Parses one HTML start or end tag at `start` (where `html[start] === '<'`), honoring quoted attribute values. */
function readHtmlTag(html: string, start: number): HtmlTag | null {
  const len = html.length;
  let i = start + 1;
  if (i >= len) return null;
  const closing = html[i] === '/';
  if (closing) i++;
  if (i >= len || !isAsciiAlpha(html[i])) return null;
  const nameStart = i;
  while (i < len && !isSpace(html[i]) && html[i] !== '/' && html[i] !== '>') i++;
  const name = html.slice(nameStart, i).toLowerCase();
  const attrs = new Map<string, string>();
  while (i < len) {
    while (i < len && (isSpace(html[i]) || html[i] === '/')) i++;
    if (i >= len) return { name, closing, start, end: len, attrs };
    if (html[i] === '>') return { name, closing, start, end: i + 1, attrs };
    const attrStart = i;
    while (i < len && !isSpace(html[i]) && html[i] !== '=' && html[i] !== '/' && html[i] !== '>') i++;
    const attrName = html.slice(attrStart, i).toLowerCase();
    while (i < len && isSpace(html[i])) i++;
    let value = '';
    if (i < len && html[i] === '=') {
      i++;
      while (i < len && isSpace(html[i])) i++;
      if (i < len && (html[i] === '"' || html[i] === "'")) {
        const q = html[i++];
        const valStart = i;
        const close = html.indexOf(q, i);
        if (close < 0) {
          value = html.slice(valStart);
          i = len;
        } else {
          value = html.slice(valStart, close);
          i = close + 1;
        }
      } else {
        const valStart = i;
        while (i < len && !isSpace(html[i]) && html[i] !== '>') i++;
        value = html.slice(valStart, i);
      }
    }
    if (attrName && !attrs.has(attrName)) attrs.set(attrName, value);
  }
  return { name, closing, start, end: len, attrs };
}

/** Skips a comment `<!-- … -->`, doctype/declaration `<!…>`, or processing instruction `<?…>` starting at `start`. */
function skipSpecial(html: string, start: number): { kind: 'comment' | 'doctype' | 'other'; end: number } | null {
  if (html.startsWith('<!--', start)) {
    const close = html.indexOf('-->', start + 4);
    return { kind: 'comment', end: close < 0 ? html.length : close + 3 };
  }
  if (html[start + 1] === '!') {
    const close = html.indexOf('>', start + 2);
    const end = close < 0 ? html.length : close + 1;
    const isDoctype = /^<!doctype(?:\s|>|$)/i.test(html.slice(start, Math.min(end, start + 12)));
    return { kind: isDoctype ? 'doctype' : 'other', end };
  }
  if (html[start + 1] === '?') {
    const close = html.indexOf('>', start + 2);
    return { kind: 'other', end: close < 0 ? html.length : close + 1 };
  }
  return null;
}

/** Advances past the body and closing tag of a raw-text element or nested `<template>`. */
function skipElementBody(html: string, from: number, tagName: string): number {
  const len = html.length;
  if (tagName !== 'template') {
    const closeRe = new RegExp(`</${tagName}(?=[\\s/>])`, 'gi');
    closeRe.lastIndex = from;
    const m = closeRe.exec(html);
    if (!m) return len;
    const gt = html.indexOf('>', m.index + m[0].length);
    return gt < 0 ? len : gt + 1;
  }
  const tplRe = /<!--|<(\/?)template(?=[\s/>])/gi;
  tplRe.lastIndex = from;
  let depth = 1;
  for (;;) {
    const m = tplRe.exec(html);
    if (!m) return len;
    if (m[0] === '<!--') {
      const end = html.indexOf('-->', m.index + 4);
      if (end < 0) return len;
      tplRe.lastIndex = end + 3;
      continue;
    }
    if (m[1]) {
      const gt = html.indexOf('>', m.index + m[0].length);
      if (gt < 0) return len;
      if (--depth === 0) return gt + 1;
      tplRe.lastIndex = gt + 1;
    } else {
      const tag = readHtmlTag(html, m.index);
      if (!tag) return len;
      depth++;
      tplRe.lastIndex = tag.end;
    }
  }
}

function isCharsetMeta(tag: HtmlTag): boolean {
  if (tag.closing || tag.name !== 'meta') return false;
  if (tag.attrs.has('charset')) return true;
  const equiv = tag.attrs.get('http-equiv');
  return equiv !== undefined && equiv.trim().toLowerCase() === 'content-type';
}

/**
 * Whether the HTML document already declares a non-empty `<base … href=…>` outside comments, scripts, styles, and
 * `<template>`/`<textarea>` blocks. Empty `href=""` or `<base target="_blank">` without `href` returns `false`.
 */
export function hasBaseHref(html: string): boolean {
  if (!/<base(?=[\s/>])/i.test(html)) return false;
  const len = html.length;
  let i = 0;
  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt < 0) return false;
    const special = skipSpecial(html, lt);
    if (special) {
      i = special.end;
      continue;
    }
    const tag = readHtmlTag(html, lt);
    if (!tag) {
      i = lt + 1;
      continue;
    }
    i = tag.end;
    if (tag.closing) continue;
    if (SKIP_CONTENT_TAGS.has(tag.name)) {
      i = skipElementBody(html, i, tag.name);
      continue;
    }
    if (tag.name === 'base') {
      const href = tag.attrs.get('href');
      if (href !== undefined && href.trim().length > 0) return true;
    }
  }
  return false;
}

/**
 * Safe offset inside `<head>` (or after `<html>` / `<!doctype>` / at start) for injected tags: keeps a leading
 * `<meta charset>` or `<meta http-equiv="content-type">` first so the 1024-byte encoding prescan is never pushed down.
 */
function findInsertOffset(html: string): number {
  const len = html.length;
  let i = 0;
  let doctypeEnd = -1;
  let htmlOpenEnd = -1;
  let headOpenEnd = -1;

  while (i < len) {
    while (i < len && isSpace(html[i])) i++;
    if (i >= len || html[i] !== '<') break;
    const special = skipSpecial(html, i);
    if (special) {
      if (special.kind === 'doctype' && doctypeEnd < 0) doctypeEnd = special.end;
      i = special.end;
      continue;
    }
    const tag = readHtmlTag(html, i);
    if (!tag) break;
    if (!tag.closing && tag.name === 'html' && htmlOpenEnd < 0) {
      htmlOpenEnd = tag.end;
      i = tag.end;
      continue;
    }
    if (!tag.closing && tag.name === 'head') {
      headOpenEnd = tag.end;
      break;
    }
    break;
  }

  const base = headOpenEnd >= 0 ? headOpenEnd : htmlOpenEnd >= 0 ? htmlOpenEnd : doctypeEnd >= 0 ? doctypeEnd : 0;
  let scan = base;
  while (scan < len) {
    while (scan < len && isSpace(html[scan])) scan++;
    if (scan >= len || html[scan] !== '<') break;
    const special = skipSpecial(html, scan);
    if (special) {
      scan = special.end;
      continue;
    }
    const tag = readHtmlTag(html, scan);
    if (!tag || tag.closing) break;
    if (isCharsetMeta(tag)) return tag.end;
    if (tag.name === 'base') {
      if (tag.attrs.has('href') && !tag.attrs.get('href')!.trim()) break;
      scan = tag.end;
      continue;
    }
    if (tag.name === 'meta') {
      scan = tag.end;
      continue;
    }
    if (tag.name === 'title') {
      scan = skipElementBody(html, tag.end, 'title');
      continue;
    }
    break;
  }
  return base;
}

function insertAtHead(html: string, snippet: string): string {
  const at = findInsertOffset(html);
  return html.slice(0, at) + snippet + html.slice(at);
}

/** The page with the zoom snippet first in its <head> (after `<meta charset>` if present, else after `<head …>` / doctype / start). */
export function withPageZoom(html: string): string {
  return insertAtHead(html, PAGE_ZOOM_SNIPPET);
}

/**
 * Prepares an HTML page for `<iframe srcDoc>` in the file viewer (T-309, T-394): adds `<base href="about:srcdoc">`
 * unless the HTML already declares its own `<base … href=…>`, plus the zoom and link-navigation snippets, preserving
 * any leading `<meta charset>`.
 */
export function preparePageHtml(html: string): string {
  const prefix = (hasBaseHref(html) ? '' : PAGE_BASE_TAG) + PAGE_REFERRER_META + PAGE_ZOOM_SNIPPET + PAGE_LINKS_SNIPPET;
  return insertAtHead(html, prefix);
}
