/**
 * PDF in the file viewer (T-309, ui/design/chat-files.md): the pages one under another in the stage's scroller, white
 * sheets on the dark stage. pdf.js loads and draws them (pdfdoc.ts, pdfpages.ts), the arithmetic is pdflayout.ts.
 *
 * - Zoom (`useDocZoom`): a pinch, Ctrl + the wheel, «− 100 % +» of the head; 100 % — by the width of the screen (on a PC
 *   no larger than 1.25 × the page's natural size; «По ширине» fills the width). A new zoom lays the sheets out at their
 *   new size in the same commit — the point under the finger stays put — and the pages are drawn anew behind it.
 * - Only the pages seen and one beside them are drawn; the sheets of a long document are in the DOM around the seen
 *   ones only (a short one — all of them: the browser's Ctrl+F finds a word on any page).
 * - The head: «стр. [3] / 12» — the page under the eye; a number and Enter go to that page (a phone: the counter only).
 * - The viewer closed or turned to another file: the loading and the drawing stop, the worker of pdf.js ends.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { IcSpinner } from '../../../icons2';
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
  parsePageInput,
  scrollForAnchor,
  scrollToPage,
  visibleRange,
  widthZoom,
  type DocLayout,
  type PageSize,
  type ScrollAnchor,
} from './pdflayout';
import { PdfPages } from './pdfpages';
import { StageTools, type StageProps } from './stage';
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
  const [viewW, setViewW] = useState(0);
  const [progress, setProgress] = useState<number | null>(null);
  const [seen, setSeen] = useState<Seen>({ first: 0, last: 0, cur: 0 });
  const sp = touch ? SPACING_TOUCH : SPACING_DESK;
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const layoutRef = useRef<DocLayout | null>(null);

  /** Scrolls to the top of page `i` (a typed number, a link of the document). */
  const goTo = useCallback((i: number) => {
    const sc = scrollRef.current;
    const l = layoutRef.current;
    if (sc && l) sc.scrollTop = scrollToPage(l, i);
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
          onGoTo: (i) => goTo(i),
        });
        setSizes(opened.pageSizes);
        setPages(opened);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        const why = pdfFailWords(e);
        if (why !== null) failRef.current(why);
      });
    return () => {
      alive = false;
      opened?.destroy();
      task.destroy().catch(() => {});
    };
  }, [url, goTo]);

  const { zoom, setZoom } = useDocZoom(scrollRef, contentRef, { disabled: !pages || !sizes || viewW <= 0 });

  const layout = useMemo(() => {
    if (!sizes?.length || viewW <= 0) return null;
    return layoutPages(sizes, zoom, viewW, sp);
  }, [sizes, viewW, zoom, sp]);
  layoutRef.current = layout;

  /** Where the window's top was (a page and a share of it): a layout of new sizes or a new width keeps it there. */
  const anchorRef = useRef<ScrollAnchor | null>(null);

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
    pagesRef.current?.setView({ layout: l, first: r.first, last: r.last, dpr: window.devicePixelRatio || 1 });
  }, []);

  // the scroller's width lays the pages out (its height only changes what is seen: the bar of a phone's browser comes and goes)
  useLayoutEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    const measure = () => {
      setViewW(sc.clientWidth);
      readScroll();
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(sc);
    return () => ro.disconnect();
  }, [readScroll]);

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
      sheets.push(<div key={i} ref={pages.ref(i)} className="pdf-page" data-page={i + 1} style={style} />);
    }
  }
  const toWidth = sizes?.length && viewW > 0 ? widthZoom(sizes[0].w, viewW, sp.pad) : 1;

  return (
    <div className="fv-fill pdf-fill">
      <div ref={scrollRef} className="fv-scroll pdf-scroll" tabIndex={touch ? undefined : 0} onScroll={readScroll} aria-label="Страницы PDF">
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
      {ready && (
        <StageTools>
          {touch ? (
            <span className="pdf-count" title={`Страница ${seen.cur + 1} из ${count}`}>
              стр. {seen.cur + 1} / {count}
            </span>
          ) : (
            <PageField
              current={seen.cur + 1}
              count={count}
              onGo={(n) => {
                goTo(n - 1);
                scrollRef.current?.focus({ preventScroll: true });
              }}
            />
          )}
          {!touch && toWidth > 1.05 && (
            <button type="button" className="btn ghost pdf-fit" onClick={() => setZoom(toWidth)} disabled={Math.abs(zoom - toWidth) < 0.01} title="Страница во всю ширину окна">
              По ширине
            </button>
          )}
        </StageTools>
      )}
    </div>
  );
}

/** «стр. [3] / 12»: the page under the eye; a number typed and Enter — to that page; Esc — the number back. */
function PageField({ current, count, onGo }: { current: number; count: number; onGo(n: number): void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const bad = draft !== null && draft !== '' && parsePageInput(draft, count) === null;
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const n = parsePageInput(draft ?? '', count);
      if (n !== null) {
        setDraft(null);
        onGo(n);
      }
    } else if (e.key === 'Escape' && draft !== null && draft !== String(current)) {
      // the first Esc gives the number back, the next one closes the viewer
      e.preventDefault();
      setDraft(String(current));
    }
  };
  return (
    <label className="pdf-goto" title="Номер страницы: впиши и нажми Enter">
      стр.
      <input
        className={`pdf-goto-input${bad ? ' bad' : ''}`}
        style={{ '--digits': String(Math.max(2, String(count).length)) } as CSSProperties}
        inputMode="numeric"
        enterKeyHint="go"
        autoComplete="off"
        spellCheck={false}
        aria-label="Номер страницы"
        aria-invalid={bad || undefined}
        value={draft ?? String(current)}
        onFocus={(e) => {
          setDraft(String(current));
          e.currentTarget.select();
        }}
        onChange={(e) => setDraft(e.target.value.replace(/\D/g, '').slice(0, 7))}
        onKeyDown={onKeyDown}
        onBlur={() => setDraft(null)}
      />
      / {count}
    </label>
  );
}
