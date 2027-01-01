import { useEffect, useMemo, useRef, useState } from 'react';
import { IcClose } from '../../../icons2';
import type { PdfPages } from './pdfpages';
import { PdfSearch, type Progress } from './pdfsearch';
import type { PageSize } from './pdflayout';

export function usePdfSearch(pages: PdfPages | null, query: string, index: number) {
  const search = useMemo(() => new PdfSearch(query.trim()), [pages, query]);
  const [result, setResult] = useState<Progress & { search: PdfSearch }>();
  useEffect(() => {
    if (!pages || !search.query) return;
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      void search.scan(pages.count, (i) => pages.textAt(i, ctl.signal), ctl.signal, (p) => setResult({ ...p, search }));
    }, 200);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [pages, search]);
  const { total, scanned, skipped } = result?.search === search ? result : { total: 0, scanned: 0, skipped: 0 };
  const available = total > index;
  useEffect(() => {
    pages?.find(available ? search.query : '', available ? search.at(index) : null);
  }, [pages, search, index, available]);
  const progress = pages && search.query && scanned < pages.count ? `Поиск ${scanned}/${pages.count}` :
    skipped ? `Пропущено страниц: ${skipped}` : '';
  return { total, progress };
}

export interface Bookmark {
  title: string;
  dest: unknown;
  items: Bookmark[];
}

interface PanelProps {
  pages: PdfPages;
  sizes: PageSize[];
  rotation: number;
  labels: string[];
  current: number;
  outline: Bookmark[];
  go(index: number): void;
  close(): void;
}

export function PdfNavigation({ pages, sizes, rotation, labels, current, outline, go, close }: PanelProps) {
  const [thumbs, setThumbs] = useState(outline.length === 0);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!thumbs || !panel.current) return;
    const root = panel.current;
    const buttons = root.querySelectorAll<HTMLButtonElement>('[data-thumb]');
    root.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'center' });
    const running = new Map<Element, AbortController>();
    const observer = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        running.get(target)?.abort();
        running.delete(target);
        if (!isIntersecting) continue;
        const ctl = new AbortController();
        running.set(target, ctl);
        const index = Number(target.getAttribute('data-thumb'));
        const host = target.firstElementChild!;
        void drawPage(pages, index, rotation, 220, ctl.signal).then((canvas) => {
          if (ctl.signal.aborted) { canvas.width = 0; return; }
          host.append(canvas);
          ctl.signal.addEventListener('abort', () => { canvas.remove(); canvas.width = 0; });
        }).catch(() => { /* the page number still works */ });
      }
    }, { root, rootMargin: '120px' });
    buttons.forEach((b) => observer.observe(b));
    return () => {
      observer.disconnect();
      for (const ctl of running.values()) ctl.abort();
    };
  }, [pages, thumbs, rotation]);

  function entries(items: Bookmark[], level = 0): React.ReactNode {
    return items.map((item, i) => <div key={i}>
      <button className="btn ghost" style={{ paddingLeft: 8 + Math.min(level, 8) * 12 }} disabled={!item.dest}
        onClick={() => { close(); void pages.goTo(item.dest); }}>{item.title}</button>
      {item.items?.length > 0 && entries(item.items, level + 1)}
    </div>);
  }
  return <aside ref={panel} className="fv-reader-panel pdf-navigation">
    <div className="fv-reader-row">
      {!!outline.length && <button className="btn ghost" aria-pressed={!thumbs} onClick={() => setThumbs(false)}>Содержание</button>}
      <button className="btn ghost" aria-pressed={thumbs} onClick={() => setThumbs(true)}>Миниатюры</button>
      <button className="btn ghost" aria-label="Закрыть панель" onClick={close}><IcClose /></button>
    </div>
    {thumbs ? <div className="pdf-thumbs">
      {sizes.map((p, i) => <button key={i} className="btn ghost" aria-current={current === i} data-thumb={i}
        onClick={() => { close(); go(i); }}>
        <span style={{ aspectRatio: String(Math.max(0.5, Math.min(2, p.w / p.h))) }} />
        {labels[i] || i + 1}
      </button>)}
    </div> : <div className="pdf-outline">{entries(outline)}</div>}
  </aside>;
}

/** Bound both axes even for very long scanned pages. A thumbnail and a print sheet own their canvas. */
async function drawPage(pages: PdfPages, index: number, rotation: number, side: number, signal: AbortSignal) {
  const page = await pages.pdf.getPage(index + 1);
  signal.throwIfAborted();
  const turn = page.rotate + rotation;
  const size = page.getViewport({ scale: 1, rotation: turn });
  const viewport = page.getViewport({ scale: side / Math.max(size.width, size.height), rotation: turn });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  const task = page.render({ canvas, viewport, background: '#fff' });
  const cancel = () => task.cancel();
  signal.addEventListener('abort', cancel);
  try {
    await task.promise;
    signal.throwIfAborted();
    return canvas;
  } catch (e) {
    canvas.width = 0;
    throw e;
  } finally {
    signal.removeEventListener('abort', cancel);
    // pdf.js defers cleanup if the ribbon is still rendering the same page.
    page.cleanup();
  }
}

/** Printing the virtual ribbon would silently omit off-screen pages. Prepare a bounded, separate print copy. */
export function usePdfPrint(pages: PdfPages | null, rotation: number, touch: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const job = useRef<AbortController | null>(null);
  const [message, setMessage] = useState('');
  useEffect(() => () => job.current?.abort(), [pages, rotation]);
  async function print() {
    const host = ref.current;
    if (!pages || !host || job.current) return;
    if (pages.count > (touch ? 8 : 32)) {
      setMessage('Для печати большого PDF нажмите «Скачать» и откройте файл.');
      return;
    }
    const ctl = new AbortController();
    job.current = ctl;
    const release = () => {
      for (const c of host.querySelectorAll('canvas')) c.width = 0;
      host.replaceChildren();
      job.current = null;
      setMessage('');
    };
    ctl.signal.addEventListener('abort', release);
    try {
      for (let i = 0; i < pages.count; i++) {
        setMessage(`Подготовка к печати ${i + 1} / ${pages.count}`);
        const page = await drawPage(pages, i, rotation, touch ? 1200 : 1600, ctl.signal);
        if (ctl.signal.aborted) { page.width = 0; return; }
        host.append(page);
      }
      window.addEventListener('afterprint', () => ctl.abort(), { once: true, signal: ctl.signal });
      window.print();
    } catch {
      if (ctl.signal.aborted) return;
      ctl.abort();
      setMessage('Печать недоступна. Скачайте PDF и откройте файл.');
    }
  }
  return {
    print,
    sheets: <>
      <div className="pdf-print" ref={ref} />
      {message && <div role="status" className="fv-reader-row pdf-print-note">{message}
        <button className="btn ghost" aria-label="Закрыть" onClick={() => { job.current?.abort(); setMessage(''); }}><IcClose /></button>
      </div>}
    </>,
  };
}
