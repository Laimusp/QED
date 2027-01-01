/**
 * PDF in the file viewer (T-309, ui/design/chat-files.md): the pages one under another in the stage's scroller, white
 * sheets on the dark stage. pdf.js loads and draws them (pdfdoc.ts, pdfpages.ts), the arithmetic is pdflayout.ts.
 *
 * - Zoom (`useDocZoom`): a pinch, Ctrl + the wheel, «− 100 % +» of the head; 100 % — by the width of the screen (on a PC
 *   no larger than 1.25 × the page's natural size; «По ширине» fills the width). A new zoom lays the sheets out at their
 *   new size in the same commit — the point under the finger stays put — and the pages are drawn anew behind it.
 * - Only the pages seen and one beside them are drawn; the sheets of a long document are in the DOM around the seen
 *   ones only. Search reads the text one page at a time even outside the mounted range.
 * - The head: navigation, search, fit, rotate and light controls.
 * - The viewer closed or turned to another file: the loading and the drawing stop, the worker of pdf.js ends.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { IcSpinner, IcClose, IcList, IcMore, IcRetry } from '../../../icons2';
import { isChunkLoadError, isNetworkLoadError } from './lazyStage';
import { openPdf } from './pdfdoc';
import { pdfFailWords } from './pdffail';
import {
  CANVAS_DESK,
  CANVAS_TOUCH,
  SPACING_DESK,
  SPACING_TOUCH,
  anchorAt,
  currentPage,
  layoutPages,
  mountRange,
  rotateSizes,
  savedAnchor,
  scrollForAnchor,
  scrollToPage,
  visibleRange,
  type DocLayout,
  type PageSize,
  type ScrollAnchor,
} from './pdflayout';
import { PdfPages } from './pdfpages';
import type { StageProps } from './stage';
import { Counter, DocumentBar, useDocumentKeys, useFind, usePaperGestures } from './documentTools';
import { PdfNavigation, usePdfPrint, usePdfSearch, type Bookmark } from './PdfNavigation';
import { useDocZoom, useViewer } from './useZoom';
import '../../../styles/viewer-pdf.css';

/** The seen pages and the one the counter names (indexes). */
interface Seen {
  first: number;
  last: number;
  cur: number;
}

export default function PdfStage({ url, onFail }: StageProps) {
  const { touch } = useViewer();
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const failRef = useRef(onFail);
  failRef.current = onFail;
  const touchRef = useRef(touch);
  touchRef.current = touch;
  const [pages, setPages] = useState<PdfPages | null>(null);
  const [sizes, setSizes] = useState<PageSize[] | null>(null);
  const [rotation, setRotation] = useState(0);
  const [light, setLight] = useState('normal');
  const [panel, setPanel] = useState<'pages' | 'display' | null>(null);
  const [outline, setOutline] = useState<Bookmark[]>([]);
  const [labels, setLabels] = useState<string[]>([]);
  const pageField = useRef<HTMLInputElement>(null);
  const positionKey = useRef('');
  const [remember, setRemember] = useState(true);
  const anchorRef = useRef<ScrollAnchor | null>(null);
  const [viewW, setViewW] = useState(0);
  const [progress, setProgress] = useState<number | null>(null);
  const [seen, setSeen] = useState<Seen>({ first: 0, last: 0, cur: 0 });
  const sp = touch ? SPACING_TOUCH : SPACING_DESK;
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const layoutRef = useRef<DocLayout | null>(null);

  /** Scrolls to the top of page `i` (a typed number, a link of the document). */
  const goTo = useCallback((i: number, xy?: { x: number; y: number }) => {
    const sc = scrollRef.current;
    const l = layoutRef.current;
    const p = l?.pages[i];
    if (!sc || !l || !p) return;
    sc.scrollTop = xy ? p.top + p.h * xy.y : scrollToPage(l, i);
    sc.scrollLeft = p.left + (xy ? p.w * xy.x : (p.w - sc.clientWidth) / 2);
    anchorRef.current = anchorAt(l.pages, sc.scrollTop);
  }, []);

  // the document: opened once per file; closing the viewer stops the loading, the drawing and the worker
  useEffect(() => {
    let alive = true;
    let opened: PdfPages | null = null;
    const task = openPdf(url);
    task.onProgress = ({ loaded, total }: { loaded: number; total: number }) => {
      if (alive && total > 0 && loaded < total) setProgress(Math.min(99, Math.floor((loaded / total) * 100)));
    };
    task.promise
      .then(async (pdf) => {
        if (!alive) return;
        if (pdf.numPages < 1) {
          failRef.current('в файле нет страниц');
          return;
        }
        const first = await pdf.getPage(1);
        if (!alive) return;
        opened = new PdfPages(pdf, first, touchRef.current ? CANVAS_TOUCH : CANVAS_DESK, {
          onSizes: (s) => {
            if (alive) setSizes(s);
          },
          onGoTo: goTo,
        });
        // PDF fingerprints let us remember the position without storing a file path or a temporary URL.
        const id = pdf.fingerprints[0];
        if (id) {
          positionKey.current = `qed.pdf.position.${id}`;
          try {
            const saved = localStorage.getItem(positionKey.current);
            setRemember(saved !== 'off');
            anchorRef.current = savedAnchor(saved, pdf.numPages);
          } catch { positionKey.current = ''; }
        }
        void pdf.getPageLabels().then((items) => { if (alive && items) setLabels(items); }).catch(() => {});
        void pdf.getOutline().then((items) => { if (alive && items) setOutline(items); }).catch(() => {});
        setSizes(opened.pageSizes);
        setPages(opened);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        const why = pdfFailWords(e);
        if (why !== null) {
          const chunk = isChunkLoadError(e);
          failRef.current(why, chunk || isNetworkLoadError(e) ? { chunk, retryable: true, error: e } : undefined);
        }
      });
    return () => {
      alive = false;
      opened?.destroy();
      task.destroy().catch(() => {});
    };
  }, [url, goTo]);

  const pageZoom = useDocZoom(scrollRef, contentRef, { disabled: !pages || !sizes || viewW <= 0, min: 0.05 });
  const { zoom, setZoom } = pageZoom;
  usePaperGestures(scrollRef, contentRef, pageZoom);
  const find = useFind(scrollRef);
  const result = usePdfSearch(pages, find.query, find.index);
  const printing = usePdfPrint(pages, rotation, touch);
  const turned = useMemo(() => rotateSizes(sizes ?? [], rotation), [sizes, rotation]);
  const layout = useMemo(() => {
    if (!turned.length || viewW <= 0) return null;
    return layoutPages(turned, zoom, viewW, sp);
  }, [turned, viewW, zoom, sp]);
  layoutRef.current = layout;

  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc || !pages || !positionKey.current) return;
    if (!remember) {
      try { localStorage.setItem(positionKey.current, 'off'); } catch { /* unavailable */ }
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const save = () => {
      clearTimeout(timer);
      if (!positionKey.current || !anchorRef.current) return;
      try { localStorage.setItem(positionKey.current, JSON.stringify(anchorRef.current)); } catch { /* unavailable */ }
    };
    const later = () => { clearTimeout(timer); timer = setTimeout(save, 250); };
    sc.addEventListener('scroll', later);
    window.addEventListener('pagehide', save);
    document.addEventListener('visibilitychange', save);
    return () => {
      save();
      sc.removeEventListener('scroll', later);
      window.removeEventListener('pagehide', save);
      document.removeEventListener('visibilitychange', save);
    };
  }, [pages, remember]);

  /** Reads the scroll: the seen pages, the current one, the anchor; tells the pages what to draw. */
  const readScroll = useCallback(() => {
    const sc = scrollRef.current;
    const l = layoutRef.current;
    if (!sc || !l || !l.pages.length) return;
    const top = sc.scrollTop;
    const h = sc.clientHeight;
    const a = anchorAt(l.pages, top);
    anchorRef.current = a;
    const r = visibleRange(l.pages, top, h) ?? { first: a?.page ?? 0, last: a?.page ?? 0 };
    const cur = currentPage(l.pages, top, h, l.height);
    setSeen((s) => (s.first === r.first && s.last === r.last && s.cur === cur ? s : { first: r.first, last: r.last, cur }));
    pagesRef.current?.setView({ layout: l, first: r.first, last: r.last, rotation, dpr: window.devicePixelRatio || 1 });
  }, [rotation]);

  // the scroller's width lays the pages out (its height only changes what is seen: the bar of a phone's browser comes and goes)
  useLayoutEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    let initial = true;
    const measure = () => {
      // Print hides the ribbon. A width of zero must not unmount the prepared print canvases.
      if (!sc.clientWidth) return;
      setViewW(sc.clientWidth);
      if (sc.clientWidth === viewW && !initial) readScroll();
    };
    measure();
    initial = false;
    const ro = new ResizeObserver(measure);
    ro.observe(sc);
    return () => ro.disconnect();
  }, [readScroll, viewW]);

  // after a new layout and before it is painted: a new zoom is anchored by useDocZoom (its effect runs first); new
  // sizes of pages or a new width keep the page at the window's top in its place; then the seen pages are read
  // anew — their sheets are in the DOM before the frame
  const lastZoom = useRef(zoom);
  useLayoutEffect(() => {
    const sc = scrollRef.current;
    if (!sc || !layout) return;
    const zoomed = lastZoom.current !== zoom;
    lastZoom.current = zoom;
    const a = anchorRef.current;
    if (!zoomed && a) {
      const want = scrollForAnchor(layout.pages, a);
      if (Math.abs(sc.scrollTop - want) >= 1) sc.scrollTop = want;
    }
    readScroll();
  }, [layout, zoom, readScroll, pages]);

  const ready = !!layout && !!pages;
  // a PC: the keys scroll the pages (↓, PgDn, Space, Home, End) at once
  useEffect(() => {
    if (ready && !touchRef.current) scrollRef.current?.focus({ preventScroll: true });
  }, [ready]);

  const count = layout?.pages.length ?? 0;
  const sheets: ReactNode[] = [];
  if (layout && pages) {
    const { lo, hi } = mountRange(seen.first, seen.last, count);
    for (let i = lo; i <= hi; i++) {
      const p = layout.pages[i];
      if (!p) break;
      const style = { top: p.top, left: p.left, width: p.w, height: p.h, '--total-scale-factor': p.scale } as CSSProperties;
      sheets.push(<div key={`${rotation}-${i}`} ref={pages.ref(i)} className="pdf-page" data-page={i + 1} style={style} />);
    }
  }
  const rotate = (d: number) => {
    const page = layout?.pages[seen.cur];
    const sc = scrollRef.current;
    if (page && sc) anchorRef.current = { page: seen.cur, frac: Math.max(0, (sc.scrollTop - page.top) / page.h) };
    setRotation((r) => (r + 360 + d) % 360);
  };
  const fit = (whole: boolean) => {
    const sc = scrollRef.current;
    const page = layout?.pages[seen.cur];
    if (!sc || !page) return;
    const width = viewW / (page.w / zoom + 2 * sp.pad);
    setZoom(whole ? Math.min(width, sc.clientHeight / (page.h / zoom + 2 * sp.pad)) : width);
    requestAnimationFrame(() => goTo(seen.cur));
    setPanel(null);
  };
  useDocumentKeys(scrollRef, (e) => {
    if (!ready) return false;
    if (e.code === 'Escape' && panel) { setPanel(null); return true; }
    if (find.key(e)) { setPanel(null); return true; }
    if (e.ctrlKey || e.metaKey) {
      if (e.code !== 'KeyP' || e.shiftKey) return false;
      void printing.print();
    } else if (e.code === 'KeyG' && !touch) {
      setPanel(null);
      pageField.current?.focus();
      pageField.current?.select();
    } else if (e.code === 'KeyR') rotate(e.shiftKey ? -90 : 90);
    else return false;
    return true;
  });
  const jump = (i: number) => {
    goTo(i);
    scrollRef.current?.focus({ preventScroll: true });
  };
  return (
    <div className="fv-fill pdf-fill" data-light={light}>
      {ready && <>
        <DocumentBar>
          <Counter inputRef={pageField} current={seen.cur} total={count} label={labels[seen.cur]} onGo={jump} />
          {find.button}
          <button className="btn ghost" aria-pressed={panel === 'pages'} aria-label={outline.length ? 'Содержание' : 'Миниатюры'}
            title={outline.length ? 'Содержание и миниатюры' : 'Миниатюры'}
            onClick={() => setPanel(panel === 'pages' ? null : 'pages')}><IcList /></button>
          <button className="btn ghost" aria-label="Повернуть вправо" title="Поворот (R, Shift+R)"
            onClick={() => rotate(90)}><IcRetry /></button>
          {!touch && <>
            <button className="btn ghost" onClick={() => fit(false)}>По ширине</button>
            <button className="btn ghost" onClick={() => fit(true)}>Вся страница</button>
          </>}
          <button className="btn ghost" aria-pressed={panel === 'display'} title="Вид и печать" aria-label="Вид и печать"
            onClick={() => setPanel(panel === 'display' ? null : 'display')}><IcMore /></button>
        </DocumentBar>
        {find.bar(result.total, result.progress)}
        {panel === 'pages' && pages && <PdfNavigation pages={pages} sizes={turned} rotation={rotation} labels={labels}
          current={seen.cur} outline={outline} go={jump} close={() => setPanel(null)} />}
        {panel === 'display' && <aside className="fv-reader-panel pdf-display">
          <div className="fv-reader-row">Вид и печать
            <button className="btn ghost" aria-label="Закрыть панель" onClick={() => setPanel(null)}><IcClose /></button>
          </div>
          {touch && <>
            <button className="btn ghost" onClick={() => fit(false)}>По ширине</button>
            <button className="btn ghost" onClick={() => fit(true)}>Вся страница</button>
          </>}
          {[['normal', 'Светлый'], ['dim', 'Приглушённый'], ['night', 'Тёмный']].map(([value, name]) =>
            <button className="btn ghost" key={value} aria-pressed={light === value}
              onClick={() => { setLight(value); setPanel(null); }}>{name}</button>)}
          {positionKey.current && <button className="btn ghost" aria-pressed={remember}
            onClick={() => setRemember(!remember)}>Запоминать страницу {remember ? '· Вкл.' : '· Выкл.'}</button>}
          <button className="btn ghost" onClick={() => { setPanel(null); void printing.print(); }}>Печать</button>
        </aside>}
        {printing.sheets}
      </>}
      <div ref={scrollRef} className="fv-scroll pdf-scroll" tabIndex={0} data-pan={zoom > 1.05} onScroll={readScroll} aria-label="Страницы PDF">
        {layout && pages && (
          <div ref={contentRef} className="pdf-doc" style={{ width: layout.width, height: layout.height }}>
            {sheets}
          </div>
        )}
      </div>
      {!ready && (
        <div className="fv-wait pdf-wait" role="status">
          <IcSpinner size={16} className="spin" />
          Открываю PDF…{progress ? ` ${progress} %` : ''}
        </div>
      )}
    </div>
  );
}
