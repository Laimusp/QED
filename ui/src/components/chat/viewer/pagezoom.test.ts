import { describe, expect, it, vi } from 'vitest';
import { PAGE_BASE_TAG, PAGE_LINKS_SNIPPET, PAGE_REFERRER_META, PAGE_ZOOM_SNIPPET, hasBaseHref, preparePageHtml, withPageZoom } from './pagezoom';

/** Runs `PAGE_LINKS_SNIPPET` in a tiny synthetic DOM/Window harness (no browser required) to unit-test every click path. */
function mountLinkHandler(opts: { baseURI?: string; elementsById?: Record<string, { scrollIntoView: () => void }>; elementsByName?: Record<string, Array<{ scrollIntoView: () => void }>>; replaceThrows?: boolean } = {}) {
  let clickListener: ((e: unknown) => void) | null = null;
  const replaced: string[] = [];
  const opened: Array<[string, string, string]> = [];
  const scrolledTo: Array<[number, number]> = [];
  const doc = {
    baseURI: opts.baseURI ?? 'about:srcdoc',
    getElementById: (id: string) => opts.elementsById?.[id] ?? null,
    getElementsByName: (name: string) => opts.elementsByName?.[name] ?? [],
  };
  const loc = {
    replace: (url: string) => {
      if (opts.replaceThrows) throw new Error('blocked');
      replaced.push(url);
    },
  };
  const win = {
    scrollTo: (x: number, y: number) => scrolledTo.push([x, y]),
    open: (url: string, target: string, features: string) => {
      opened.push([url, target, features]);
      return null;
    },
  };
  const body = PAGE_LINKS_SNIPPET.replace(/^<script>/, '').replace(/<\/script>$/, '');
  const run = new Function('addEventListener', 'document', 'location', 'window', body);
  run(
    (type: string, fn: (e: unknown) => void) => {
      if (type === 'click') clickListener = fn;
    },
    doc,
    loc,
    win,
  );
  expect(clickListener).toBeTypeOf('function');

  function dispatchClick(
    link: { tag?: string; href?: string | null; xlinkHref?: string | null; target?: string | null; resolvedHref?: string | { baseVal: string } } | null,
    eventOverrides: Partial<{ defaultPrevented: boolean; button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = {},
  ) {
    const XLINK = 'http://www.w3.org/1999/xlink';
    const node = link
      ? {
          nodeType: 1,
          localName: link.tag ?? 'a',
          tagName: (link.tag ?? 'a').toUpperCase(),
          href: link.resolvedHref ?? link.href ?? '',
          hasAttribute: (name: string) => (name === 'href' ? link.href !== undefined && link.href !== null : name === 'target' ? link.target !== undefined && link.target !== null : false),
          getAttribute: (name: string) => (name === 'href' ? (link.href ?? null) : name === 'target' ? (link.target ?? null) : null),
          hasAttributeNS: (ns: string, name: string) => ns === XLINK && name === 'href' && link.xlinkHref !== undefined && link.xlinkHref !== null,
          getAttributeNS: (ns: string, name: string) => (ns === XLINK && name === 'href' ? (link.xlinkHref ?? null) : null),
        }
      : null;
    const preventDefault = vi.fn();
    const event = {
      defaultPrevented: false,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      target: node ?? { nodeType: 1, localName: 'div' },
      composedPath: () => (node ? [{ nodeType: 3 }, node, { nodeType: 1, localName: 'body' }] : [{ nodeType: 1, localName: 'div' }]),
      preventDefault,
      ...eventOverrides,
    };
    clickListener!(event);
    return { preventDefault, prevented: preventDefault.mock.calls.length > 0 };
  }

  return { dispatchClick, replaced, opened, scrolledTo };
}

describe('hasBaseHref: detects real non-empty <base href> tags (T-394)', () => {
  it('detects standard, uppercase, unquoted, and tightly packed <base href> attributes', () => {
    expect(hasBaseHref('<head><base href="https://example.com/"></head>')).toBe(true);
    expect(hasBaseHref("<head><BASE HREF='https://example.com/docs/'></head>")).toBe(true);
    expect(hasBaseHref('<head><base href=https://example.com/></head>')).toBe(true);
    expect(hasBaseHref('<head><base target="_blank" href="/docs/"></head>')).toBe(true);
    expect(hasBaseHref('<head><base target="_blank"href="https://example.com/"></head>')).toBe(true);
    expect(hasBaseHref('<head><base href="about:srcdoc"></head>')).toBe(true);
  });

  it('ignores missing href, empty href, data-href, basefont, comments, scripts, styles, and templates', () => {
    expect(hasBaseHref('<head><title>x</title></head>')).toBe(false);
    expect(hasBaseHref('<head><base target="_blank"></head>')).toBe(false);
    expect(hasBaseHref('<head><base href=""></head>')).toBe(false);
    expect(hasBaseHref('<head><base href="   "></head>')).toBe(false);
    expect(hasBaseHref('<head><base href></head>')).toBe(false);
    expect(hasBaseHref('<head><base data-href="https://example.com/"></head>')).toBe(false);
    expect(hasBaseHref('<head><basefont size="3"></head>')).toBe(false);
    expect(hasBaseHref('<head><!-- <base href="https://example.com/"> --></head>')).toBe(false);
    expect(hasBaseHref('<head><script>const x = \'<base href="https://example.com/">\';</script></head>')).toBe(false);
    expect(hasBaseHref('<head><style>/* <base href="https://example.com/"> */</style></head>')).toBe(false);
    expect(hasBaseHref('<body><template><base href="https://example.com/"></template></body>')).toBe(false);
    expect(hasBaseHref('<body><template><template></template><base href="https://example.com/"></template></body>')).toBe(false);
    expect(hasBaseHref('<body><textarea><base href="https://example.com/"></textarea></body>')).toBe(false);
  });
});

describe('preparePageHtml: about:srcdoc base, <meta charset>, and snippets (T-394)', () => {
  const ALL = PAGE_BASE_TAG + PAGE_REFERRER_META + PAGE_ZOOM_SNIPPET + PAGE_LINKS_SNIPPET;
  const NO_BASE = PAGE_REFERRER_META + PAGE_ZOOM_SNIPPET + PAGE_LINKS_SNIPPET;

  it('injects <base href="about:srcdoc"> and scripts right after <meta charset>, keeping charset first in <head>', () => {
    const src = '<!doctype html>\n<html lang="ru">\n<head>\n<meta charset="UTF-8">\n<title>Отчёт</title>\n</head><body><a href="#make">x</a></body></html>';
    const out = preparePageHtml(src);
    expect(out).toBe(`<!doctype html>\n<html lang="ru">\n<head>\n<meta charset="UTF-8">${ALL}\n<title>Отчёт</title>\n</head><body><a href="#make">x</a></body></html>`);
    expect(out.indexOf('<meta charset="UTF-8">')).toBeLessThan(out.indexOf(PAGE_BASE_TAG));
    expect(out.indexOf('<meta charset="UTF-8">')).toBeLessThan(100);
  });

  it('keeps <meta charset> before injected scripts even when viewport meta or <title> precedes it, and handles HTML4 Content-Type meta', () => {
    const afterViewport = '<head><meta name="viewport" content="width=device-width"><meta charset="utf-8"><link rel="stylesheet" href="a.css"></head>';
    expect(preparePageHtml(afterViewport)).toBe(`<head><meta name="viewport" content="width=device-width"><meta charset="utf-8">${ALL}<link rel="stylesheet" href="a.css"></head>`);

    const html4 = '<head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"><title>x</title></head>';
    expect(preparePageHtml(html4)).toBe(`<head><meta http-equiv="Content-Type" content="text/html; charset=utf-8">${ALL}<title>x</title></head>`);
  });

  it('preserves an existing non-empty <base href> without adding a second <base>, while still adding zoom and link handlers', () => {
    const src = '<!doctype html><html><head><meta charset="utf-8"><base href="https://docs.example.com/guide/"><title>x</title></head><body></body></html>';
    const out = preparePageHtml(src);
    expect(out).toBe(`<!doctype html><html><head><meta charset="utf-8">${NO_BASE}<base href="https://docs.example.com/guide/"><title>x</title></head><body></body></html>`);
    expect(out).not.toContain(PAGE_BASE_TAG);
  });

  it('still injects <base href="about:srcdoc"> when only <base target="_blank"> or empty <base href=""> exists', () => {
    const targetOnly = '<!doctype html><html><head><meta charset="utf-8"><base target="_blank"></head><body></body></html>';
    expect(preparePageHtml(targetOnly)).toContain(PAGE_BASE_TAG);

    const emptyBaseFirst = '<!doctype html><html><head><base href=""><meta charset="utf-8"></head><body></body></html>';
    const fixed = preparePageHtml(emptyBaseFirst);
    expect(fixed.indexOf(PAGE_BASE_TAG)).toBeLessThan(fixed.indexOf('<base href="">'));
  });

  it('handles comment-hidden <head>, <html> without <head>, doctype-only fragments, and bare fragments', () => {
    const commentedHead = '<!-- <head> --><!doctype html><html><head><meta charset="utf-8"></head><body>b</body></html>';
    expect(preparePageHtml(commentedHead)).toBe(`<!-- <head> --><!doctype html><html><head><meta charset="utf-8">${ALL}</head><body>b</body></html>`);

    const noHead = '<!doctype html><html lang="ru"><body><p>hi</p></body></html>';
    expect(preparePageHtml(noHead)).toBe(`<!doctype html><html lang="ru">${ALL}<body><p>hi</p></body></html>`);

    const fragment = '<p>hi</p>';
    expect(preparePageHtml(fragment)).toBe(`${ALL}<p>hi</p>`);

    const scriptFakeHead = '<!doctype html><body><script>const s = "<head>";</script></body>';
    expect(preparePageHtml(scriptFakeHead)).toBe(`<!doctype html>${ALL}<body><script>const s = "<head>";</script></body>`);
  });

  it('keeps withPageZoom preserving <meta charset> without breaking existing no-meta behavior', () => {
    expect(withPageZoom('<head><meta charset="utf-8"><title>x</title></head>')).toBe(`<head><meta charset="utf-8">${PAGE_ZOOM_SNIPPET}<title>x</title></head>`);
    expect(PAGE_LINKS_SNIPPET.slice(0, -'</script>'.length)).not.toMatch(/<\/script/i);
  });
});

describe('PAGE_LINKS_SNIPPET click handling (T-394)', () => {
  it('handles #id, #, #top, Cyrillic, percent-encoded, about:srcdoc#id, and SVG xlink:href anchors via location.replace without adding history', () => {
    const h = mountLinkHandler();
    expect(h.dispatchClick({ href: '#make' }).prevented).toBe(true);
    expect(h.dispatchClick({ href: '#' }).prevented).toBe(true);
    expect(h.dispatchClick({ href: '#top' }).prevented).toBe(true);
    expect(h.dispatchClick({ href: '#раздел' }).prevented).toBe(true);
    expect(h.dispatchClick({ href: '#%D1%80%D0%B0%D0%B7%D0%B4%D0%B5%D0%BB' }).prevented).toBe(true);
    expect(h.dispatchClick({ href: 'about:srcdoc#sec2' }).prevented).toBe(true);
    expect(h.dispatchClick({ href: null, xlinkHref: '#diagram' }).prevented).toBe(true);
    expect(h.dispatchClick({ tag: 'area', href: '#zone' }).prevented).toBe(true);
    expect(h.replaced).toEqual(['about:srcdoc#make', 'about:srcdoc#', 'about:srcdoc#top', 'about:srcdoc#раздел', 'about:srcdoc#%D1%80%D0%B0%D0%B7%D0%B4%D0%B5%D0%BB', 'about:srcdoc#sec2', 'about:srcdoc#diagram', 'about:srcdoc#zone']);
    expect(h.opened).toEqual([]);
  });

  it('falls back to scrollIntoView / scrollTo(0, 0) for Cyrillic, percent-encoded, and #/#top if location.replace throws', () => {
    const scrollSec = vi.fn();
    const scrollLegacy = vi.fn();
    const h = mountLinkHandler({
      replaceThrows: true,
      elementsById: { раздел: { scrollIntoView: scrollSec } },
      elementsByName: { legacy: [{ scrollIntoView: scrollLegacy }] },
    });
    h.dispatchClick({ href: '#%D1%80%D0%B0%D0%B7%D0%B4%D0%B5%D0%BB' });
    h.dispatchClick({ href: '#legacy' });
    h.dispatchClick({ href: '#' });
    h.dispatchClick({ href: '#top' });
    expect(scrollSec).toHaveBeenCalledTimes(1);
    expect(scrollLegacy).toHaveBeenCalledTimes(1);
    expect(h.scrolledTo).toEqual([
      [0, 0],
      [0, 0],
    ]);
  });

  it('opens external http(s) and protocol-relative links without target="_blank" in a new tab with noopener,noreferrer', () => {
    const h = mountLinkHandler();
    expect(h.dispatchClick({ href: 'https://example.com/docs' }).prevented).toBe(true);
    expect(h.dispatchClick({ href: 'http://example.com/a', target: '_self' }).prevented).toBe(true);
    expect(h.dispatchClick({ href: 'https://example.com/b', target: '_top' }).prevented).toBe(true);
    expect(h.dispatchClick({ href: 'https://example.com/c', target: '_parent' }).prevented).toBe(true);
    expect(h.dispatchClick({ href: '//example.com/proto' }).prevented).toBe(true);
    expect(h.dispatchClick({ href: '//example.com/proto-blank', target: '_blank' }).prevented).toBe(true);
    expect(h.opened).toEqual([
      ['https://example.com/docs', '_blank', 'noopener,noreferrer'],
      ['http://example.com/a', '_blank', 'noopener,noreferrer'],
      ['https://example.com/b', '_blank', 'noopener,noreferrer'],
      ['https://example.com/c', '_blank', 'noopener,noreferrer'],
      ['https://example.com/proto', '_blank', 'noopener,noreferrer'],
      ['https://example.com/proto-blank', '_blank', 'noopener,noreferrer'],
    ]);
  });

  it('lets native handling run for target="_blank" http(s), named child frames, mailto/tel/javascript, modified clicks, and page-prevented clicks', () => {
    const h = mountLinkHandler();
    expect(h.dispatchClick({ href: 'https://example.com', target: '_blank' }).prevented).toBe(false);
    expect(h.dispatchClick({ href: 'https://example.com', target: 'childFrame' }).prevented).toBe(false);
    expect(h.dispatchClick({ href: 'mailto:dev@example.invalid' }).prevented).toBe(false);
    expect(h.dispatchClick({ href: 'tel:+10000000000' }).prevented).toBe(false);
    expect(h.dispatchClick({ href: 'javascript:void(0)' }).prevented).toBe(false);
    expect(h.dispatchClick({ href: '#make' }, { defaultPrevented: true }).prevented).toBe(false);
    expect(h.dispatchClick({ href: 'https://example.com' }, { ctrlKey: true }).prevented).toBe(false);
    expect(h.dispatchClick({ href: 'https://example.com' }, { metaKey: true }).prevented).toBe(false);
    expect(h.dispatchClick({ href: 'https://example.com' }, { button: 1 }).prevented).toBe(false);
    expect(h.opened).toEqual([]);
    expect(h.replaced).toEqual([]);
  });

  it('handles documents with their own <base href="https://..."> cleanly: #anchor stays in srcdoc, relative links open externally', () => {
    const h = mountLinkHandler({ baseURI: 'https://docs.example.com/guide/' });
    expect(h.dispatchClick({ href: '#section' }).prevented).toBe(true);
    expect(h.replaced).toEqual(['about:srcdoc#section']);
    expect(h.dispatchClick({ href: 'chapter2.html' }).prevented).toBe(true);
    expect(h.opened).toEqual([['https://docs.example.com/guide/chapter2.html', '_blank', 'noopener,noreferrer']]);
    // explicit target="_blank" on #anchor under an external <base href> respects the document's intent
    expect(h.dispatchClick({ href: '#ext', target: '_blank' }).prevented).toBe(false);
  });

  it('prevents bare unresolvable relative links (empty href, /board, other.html) under about:srcdoc from blanking the iframe', () => {
    const h = mountLinkHandler({ baseURI: 'about:srcdoc' });
    expect(h.dispatchClick({ href: '' }).prevented).toBe(true);
    expect(h.dispatchClick({ href: '/board' }).prevented).toBe(true);
    expect(h.dispatchClick({ href: 'other.html' }).prevented).toBe(true);
    expect(h.opened).toEqual([]);
    expect(h.replaced).toEqual([]);
  });
});
