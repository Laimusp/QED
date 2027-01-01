/**
 * A Word document in the viewer (T-309, ui/design/chat-files.md §«Просмотрщик»): docx-preview lays it out as pages —
 * white paper on the dark stage, headers and footers, footnotes, pictures, tables; the text is real (Ctrl+F finds it,
 * it is selected and copied). «100 %» — a page as wide as the stage, never past its own size (A4 on a phone comes down to
 * the screen's width, on a PC it is Word's 100 %); a pinch, Ctrl + the wheel and «− +» zoom it (CSS `zoom`: the letters
 * are laid out anew, sharp at any zoom). The library's styles are scoped by its class and live inside the stage; a
 * document's embedded font never replaces a font of the board.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { IcClose, IcList, IcSpinner } from '../../../icons2';
import '../../../styles/viewer-office.css';
import { importWithRetry, isChunkLoadError, isRetryableImportError } from './lazyStage';
import { blobUrlsIn, headingLevel, wordFeatures, loadFailure, officeCheck, readFailure, stripBoardFonts, wordLineHeight, wordLineHeights } from './officeDocx';
import { UNSAFE_ELEMENTS, eachLimited, imagePlan, linkAction, svgDataUrl } from './officeMedia';
import { PAGE_GAP_PC, PAGE_GAP_TOUCH, fitPage } from './officeFit';
import { loadBytes, type StageProps } from './stage';
import { VIEW_BYTES } from '../fileview';
import { useDocZoom, useViewer } from './useZoom';
import { CopyButton, Counter, DocumentBar, useDocumentKeys, useFind, useNarrow, usePaperGestures } from './documentTools';
import { markText, selectMatch } from './documentText';

/** docx-preview's class: its styles are `.fv-dx…`, nothing of the board is named so */
const DX = 'fv-dx';

export default function DocxStage({ url, onFail }: StageProps) {
  const { touch } = useViewer();
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const styleRef = useRef<HTMLDivElement>(null);
  /** the widest page's own width, px; 0 — not laid out yet */
  const [pageW, setPageW] = useState(0);
  const [stageW, setStageW] = useState(0);
  const fail = useRef(onFail);
  fail.current = onFail;
  const [leaves, setLeaves] = useState<HTMLElement[]>([]);
  const [outline, setOutline] = useState<{ node: HTMLElement; title: string; depth: number }[]>([]);
  const [current, setCurrent] = useState(0);
  const [section, setSection] = useState(0);
  const [contents, setContents] = useState(false);
  const [reviewCount, setReviewCount] = useState(0);
  const [review, setReview] = useState(false);
  const [mode, setMode] = useState<boolean | null>(null);
  const narrow = useNarrow('(max-width: 639px)');
  const ready = pageW > 0;
  const reading = ready && (mode ?? narrow);
  const pageZoom = useDocZoom(scrollRef, contentRef, { disabled: !ready || reading, min: 0.05 });
  usePaperGestures(scrollRef, contentRef, pageZoom, reading);
  const find = useFind(scrollRef);
  const [hits, setHits] = useState<HTMLElement[][]>([]);
  useDocumentKeys(scrollRef, (e) => {
    if (e.code === 'Escape' && contents) { setContents(false); return true; }
    if (!find.key(e)) return false;
    setContents(false);
    return true;
  });

  useEffect(() => {
    const ctl = new AbortController();
    const body = bodyRef.current;
    const styles = styleRef.current;
    /** the Blob URLs of this document (pictures, fonts): freed on close; one made after the close is freed at once */
    let blobs: string[] = [];
    const own = (u: string): boolean => {
      if (ctl.signal.aborted) {
        URL.revokeObjectURL(u);
        return false;
      }
      blobs.push(u);
      return true;
    };
    const wipe = () => {
      if (body) body.textContent = '';
      if (styles) styles.textContent = '';
    };
    void (async () => {
      let data: ArrayBuffer;
      try {
        data = (await loadBytes(url, ctl.signal, undefined, VIEW_BYTES.docx)).data;
      } catch (e) {
        if (!ctl.signal.aborted) fail.current(loadFailure(e));
        return;
      }
      try {
        // the kind by the first bytes and the unpacked size by the table of contents — before anything is unpacked
        const why = officeCheck(new Uint8Array(data), 'word');
        if (why) return fail.current(why);
        const { parseAsync, renderDocument } = await importWithRetry(() => import('docx-preview'), { signal: ctl.signal });
        if (ctl.signal.aborted || !body || !styles) return;
        const doc = await parseAsync(data, { renderAltChunks: false });
        if (ctl.signal.aborted) return;
        const features = wordFeatures(doc);
        const nodes = await renderDocument(doc, {
          className: DX,
          inWrapper: true,
          ignoreWidth: false,
          ignoreHeight: false,
          ignoreFonts: false,
          breakPages: true,
          ignoreLastRenderedPageBreak: true,
          renderHeaders: true,
          renderFooters: true,
          renderFootnotes: true,
          renderEndnotes: true,
          renderComments: features.comments > 0,
          renderChanges: features.changes > 0,
          // an «alt chunk» is an HTML page inside the file: docx-preview puts it in an <iframe> without a sandbox,
          // its scripts would run as the board — never drawn
          renderAltChunks: false,
          useBase64URL: false,
          experimental: false,
        });
        for (const node of nodes) (node.nodeName === 'STYLE' ? styles : body).append(node);
        // the library's Blob URLs: every one is ours to free, whatever happens next
        for (const s of Array.from(styles.querySelectorAll('style'))) blobUrlsIn(s.textContent ?? '').forEach(own);
        const pics = picturesOf(body);
        pics.forEach((p) => own(p.url));
        if (ctl.signal.aborted) return wipe();
        // nothing that runs or loads beside the board; links only to the web, the mail and the document's bookmarks
        for (const e of Array.from(body.querySelectorAll(UNSAFE_ELEMENTS))) e.remove();
        tameLinks(body);
        for (const s of Array.from(styles.querySelectorAll('style'))) {
          const text = s.textContent ?? '';
          const safe = stripBoardFonts(wordLineHeights(text));
          if (safe !== text) s.textContent = safe;
        }
        // a paragraph's own spacing, written on it
        for (const e of Array.from(body.querySelectorAll<HTMLElement>('[style*="line-height"]'))) {
          const lh = wordLineHeight(e.style.lineHeight);
          if (lh) e.style.lineHeight = lh;
        }
        // the pictures under a type checked by their bytes (a file's own content type may say text/html)
        await eachLimited(pics, 4, async (p) => {
          const next = await safePicture(p.url, ctl.signal);
          if (next === p.url) return;
          // a new URL (or none): the library's one is not shown any more
          URL.revokeObjectURL(p.url);
          if (next?.startsWith('blob:') && !own(next)) return;
          if (!ctl.signal.aborted) p.set(next);
        });
        if (ctl.signal.aborted) return wipe();
        const pages = Array.from(body.querySelectorAll<HTMLElement>(`section.${DX}`));
        if (pages.length === 0) return fail.current('в документе нет страниц');
        prepareComments(body);
        const headings = [];
        for (const node of body.querySelectorAll<HTMLElement>('article :is(h1,h2,h3,p)')) {
          if (node.closest('.fv-dx-comment-popover')) continue;
          const style = Array.from(node.classList).find((s) => s.startsWith('fv-dx_'))?.slice(6) ?? '';
          const depth = features.headings.get(style) ?? (headingLevel(style) || headingLevel(node.tagName));
          const title = (node.textContent ?? '').trim();
          if (!depth || !title) continue;
          node.dataset.depth = String(depth);
          headings.push({ node, title, depth });
        }
        setOutline(headings);
        setReviewCount(features.comments + features.changes);
        setLeaves(pages);
        setPageW(Math.max(...pages.map((p) => p.offsetWidth)));
      } catch (e) {
        if (!ctl.signal.aborted) {
          const chunk = isChunkLoadError(e);
          fail.current(readFailure(e, 'word'), isRetryableImportError(e) ? { chunk, retryable: true, error: e } : undefined);
        }
      }
    })();
    // a jump to a bookmark of the document: inside the stage, the board's address untouched
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.('a[data-fv-anchor]');
      if (!a || !body?.contains(a)) return;
      e.preventDefault();
      const id = a.getAttribute('data-fv-anchor') ?? '';
      const to = body.querySelector(`[id="${CSS.escape(id)}"], a[name="${CSS.escape(id)}"]`);
      to?.scrollIntoView({ block: 'start' });
    };
    body?.addEventListener('click', onClick);
    return () => {
      ctl.abort();
      CSS.highlights?.delete('fv-dx-comments');
      body?.removeEventListener('click', onClick);
      for (const u of blobs) URL.revokeObjectURL(u);
      blobs = [];
      wipe();
    };
  }, [url]);

  // the stage's width: the page's «100 %» follows it (a phone turned, the window resized)
  useLayoutEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    const ro = new ResizeObserver(() => setStageW(sc.clientWidth));
    ro.observe(sc);
    setStageW(sc.clientWidth);
    return () => ro.disconnect();
  }, []);

  const gap = touch ? PAGE_GAP_TOUCH : PAGE_GAP_PC;
  const fit = fitPage(pageW, stageW, gap);
  const blocks = useRef<HTMLElement[]>([]);
  const anchor = useRef<{ node: HTMLElement; fraction: number } | null>(null);
  const oldZoom = useRef(pageZoom.zoom);
  const sections = leaves.length === 1 && outline.length > 0;
  const scrollTo = (node: HTMLElement) => {
    setContents(false);
    node?.scrollIntoView({ block: 'start', inline: 'nearest' });
    scrollRef.current?.focus({ preventScroll: true });
  };
  function track() {
    const sc = scrollRef.current;
    if (!sc || !ready) return;
    const top = sc.getBoundingClientRect().top;
    const line = top + sc.clientHeight / 2;
    const end = sc.scrollTop > 0 && sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 2;
    const page = lastBefore(leaves, line);
    setCurrent(end ? leaves.length - 1 : page);
    setSection(end ? Math.max(0, outline.length - 1) : lastBefore(outline, line, (h) => h.node));
    const list = blocks.current;
    const at = lastBefore(list, top + 1);
    const previous = list[at];
    const node = previous?.getBoundingClientRect().bottom < top && list[at + 1] ? list[at + 1] : previous ?? leaves[page];
    const rect = node.getBoundingClientRect();
    anchor.current = { node, fraction: Math.max(0, Math.min(1, (top - rect.top) / Math.max(1, rect.height))) };
  }

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !ready) return;
    blocks.current = Array.from(body.querySelectorAll<HTMLElement>('article > p, article > table'));
  }, [ready]);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !ready) return;
    for (const el of body.querySelectorAll<HTMLElement>('del, .fv-dx-comment-popover')) el.hidden = !review;
  }, [ready, review]);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !ready) return;
    setHits(markText(body, find.query));
  }, [ready, find.query, review]);
  useLayoutEffect(() => selectMatch(hits, find.index, true), [hits, find.index]);
  useLayoutEffect(() => {
    const sc = scrollRef.current;
    const a = anchor.current;
    if (!sc || !ready) return;
    if (a && a.node.isConnected && sc.scrollTop > 0 && oldZoom.current === pageZoom.zoom) {
      const r = a.node.getBoundingClientRect();
      sc.scrollTop += r.top - sc.getBoundingClientRect().top + a.fraction * r.height;
    }
    oldZoom.current = pageZoom.zoom;
    track();
  }, [stageW, reading, review, pageZoom.zoom, ready]);
  useEffect(() => {
    if (ready && !touch) scrollRef.current?.focus({ preventScroll: true });
  }, [ready, touch]);

  const whole = () => {
    const sc = scrollRef.current;
    const leaf = leaves[current];
    if (!sc || !leaf) return;
    const height = leaf.getBoundingClientRect().height / pageZoom.zoom;
    pageZoom.setZoom(Math.min(1, sc.clientHeight / (height + 2 * gap)));
    requestAnimationFrame(() => scrollTo(leaf));
  };
  return (
    <div className={`fv-fill fv-office fv-docx${reading ? ' reading' : ''}${review ? ' reviewing' : ''}`}>
      {ready && <>
        <DocumentBar>
          <Counter current={sections ? section : current} total={sections ? outline.length : leaves.length}
            unit={sections ? 'раздел' : 'стр.'} onGo={(i) => scrollTo(sections ? outline[i].node : leaves[i])} />
          {find.button}
          {!!outline.length && <button className="btn ghost" aria-label="Содержание" title="Содержание" aria-pressed={contents}
            onClick={() => setContents(!contents)}><IcList /></button>}
          <button className="btn ghost" title="Удобное чтение" aria-pressed={reading}
            onClick={() => setMode(!reading)}>{reading ? 'Лист' : 'Чтение'}</button>
          {!touch && !reading && <button className="btn ghost" onClick={whole}>Вся страница</button>}
          {reviewCount > 0 && <button className="btn ghost" aria-pressed={review}
            onClick={() => { find.resetIndex(); setReview(!review); }}>Замечания ({reviewCount})</button>}
          <CopyButton label="Копировать весь текст" text={() => bodyRef.current?.innerText ?? ''} />
        </DocumentBar>
        {find.bar(hits.length)}
        {contents && <aside className="fv-reader-panel">
          <div className="fv-reader-row">Содержание
            <button className="btn ghost" aria-label="Закрыть содержание" onClick={() => setContents(false)}><IcClose /></button>
          </div>
          {outline.map((h, i) => <button key={i} className="btn ghost" style={{ paddingLeft: 12 * h.depth }}
            aria-current={section === i} onClick={() => scrollTo(h.node)}>{h.title}</button>)}
        </aside>}
      </>}
      {!ready && (
        <div className="fv-wait fv-office-wait">
          <IcSpinner size={16} className="spin" />
          Открываю документ…
        </div>
      )}
      <div ref={scrollRef} tabIndex={0} onScroll={track} className="fv-scroll fv-office-scroll" data-pan={!reading && pageZoom.zoom > 1.05} aria-busy={!ready || undefined}>
        <div className="fv-office-center">
          <div ref={contentRef} className="fv-office-content">
            {/* the pages at the zoom: the gap around them is the screen's gap at «100 %» and grows with the zoom */}
            <div className="fv-office-zoom" style={ready ? { zoom: reading ? 1 : fit * pageZoom.zoom, padding: reading ? 0 : `${gap / fit}px` } : { visibility: 'hidden' }}>
              <div ref={styleRef} className="fv-docx-styles" />
              <div ref={bodyRef} className="fv-docx-body" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** A picture docx-preview put in the page under a Blob URL: an `<img>`, or an `<image>` of a VML drawing. */
interface Picture {
  url: string;
  set(next: string | null): void;
}

function picturesOf(body: HTMLElement): Picture[] {
  const out: Picture[] = [];
  for (const img of Array.from(body.querySelectorAll('img'))) {
    const u = img.getAttribute('src') ?? '';
    if (u.startsWith('blob:')) out.push({ url: u, set: (n) => (n ? (img.src = n) : img.removeAttribute('src')) });
  }
  for (const im of Array.from(body.querySelectorAll('image'))) {
    const u = im.getAttribute('href') ?? im.getAttribute('xlink:href') ?? '';
    if (u.startsWith('blob:'))
      out.push({
        url: u,
        set: (n) => {
          im.removeAttribute('xlink:href');
          if (n) im.setAttribute('href', n);
          else im.removeAttribute('href');
        },
      });
  }
  return out;
}

/**
 * A picture's Blob URL → the URL to show it by: a raster under its own type, an SVG as `data:`, anything else as bytes
 * no browser renders as a page; null — it is unreadable. The library's URL stays ours to free.
 */
async function safePicture(url: string, signal: AbortSignal): Promise<string | null> {
  try {
    const blob = await (await fetch(url, { signal })).blob();
    const head = new Uint8Array(await blob.slice(0, 2048).arrayBuffer());
    const plan = imagePlan(head);
    if (plan.kind === 'data') return svgDataUrl(new Uint8Array(await blob.arrayBuffer()));
    if (blob.type === plan.type) return url;
    return URL.createObjectURL(new Blob([blob], { type: plan.type }));
  } catch {
    return null;
  }
}

/** Every link of the document: out to the web and the mail in a new tab, a bookmark inside, anything else no link. */
function tameLinks(body: HTMLElement): void {
  for (const a of Array.from(body.querySelectorAll('a'))) {
    const act = linkAction(a.getAttribute('href'));
    a.removeAttribute('target');
    a.removeAttribute('data-fv-anchor');
    if (act.kind === 'external') {
      a.setAttribute('href', act.href);
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    } else if (act.kind === 'anchor') {
      a.setAttribute('href', `#${encodeURIComponent(act.id)}`);
      a.setAttribute('data-fv-anchor', act.id);
    } else a.removeAttribute('href');
  }
}

function lastBefore<T>(list: T[], y: number, element: (item: T) => HTMLElement = (n) => n as HTMLElement) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (element(list[m]).getBoundingClientRect().top <= y) lo = m + 1;
    else hi = m;
  }
  return Math.max(0, lo - 1);
}

/** Show comments inline (also on touch). Safari without CSS Custom Highlights keeps the same ranges as spans. */
function prepareComments(body: HTMLElement) {
  // A comment can end mid-word. Keep its whole note below that paragraph, not between its runs.
  const after = new Map<Element, Element>();
  for (const ref of body.querySelectorAll<HTMLElement>('.fv-dx-comment-ref')) {
    const p = ref.closest('p');
    const note = ref.nextElementSibling;
    if (p && note?.classList.contains('fv-dx-comment-popover')) {
      (after.get(p) ?? p).after(note);
      after.set(p, note);
    }
    ref.remove();
  }
  if (typeof globalThis.Highlight === 'function' && CSS.highlights) return;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_COMMENT | NodeFilter.SHOW_TEXT);
  const active = new Set<string>();
  const nodes: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n instanceof Comment) {
      const m = /^(start|end) of comment #(.+)$/.exec(n.data);
      if (m?.[1] === 'start') active.add(m[2]);
      else if (m) active.delete(m[2]);
    } else if (n instanceof Text && active.size) nodes.push(n);
  }
  for (const node of nodes) {
    const span = document.createElement('span');
    span.className = 'fv-dx-highlight';
    node.replaceWith(span);
    span.appendChild(node);
  }
}
