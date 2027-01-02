/** Native text in the ribbon, separate fitted views for presenting and browsing. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import JSZip from 'jszip';
import { IcSpinner, IcClose, IcList, IcPlay, IcBoard, IcChevronLeft, IcChevronRight } from '../../../icons2';
import '../../../styles/viewer-office.css';
import { loadFailure, officeCheck, readFailure } from './officeDocx';
import { eachLimited, imagePlan, svgDataUrl } from './officeMedia';
import { PAGE_GAP_PC, PAGE_GAP_TOUCH, currentSlide, fitSlide, showIndex, slideStep, slideSwipe } from './officeFit';
import { readDeck, type Deck, type Fill, type Item } from './officePptx';
import { drawSlide, fitDrawing } from './officeSlides';
import { loadBytes, type StageProps } from './stage';
import { VIEW_BYTES } from '../fileview';
import { useDocZoom, useViewer } from './useZoom';
import { CopyButton, Counter, DocumentBar, useDocumentKeys } from './documentTools';

type LoadedDeck = Deck & { media(src: string): string | null };
type Panel = 'grid' | 'list' | 'notes' | null;

/** Pictures a browser never draws: not unpacked at all (their place stays a grey box). */
const NEVER_DRAWN = new Set(['emf', 'wmf', 'emz', 'wmz', 'pict', 'eps']);

/** Every picture the slides use (pictures, picture fills, backgrounds). */
function mediaOf(deck: Deck): Set<string> {
  const out = new Set<string>();
  const fill = (f: Fill | null) => {
    if (f?.type === 'image') out.add(f.src);
  };
  const walk = (it: Item) => {
    if (it.kind === 'pic' && it.src) out.add(it.src);
    else if (it.kind === 'shape') fill(it.fill);
    else if (it.kind === 'group') it.children.forEach(walk);
  };
  for (const s of deck.slides) {
    fill(s.bg);
    s.items.forEach(walk);
  }
  return out;
}

export default function PptxStage({ url, onFail }: StageProps) {
  const { touch } = useViewer();
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const slidesRef = useRef<HTMLDivElement>(null);
  const [deck, setDeck] = useState<LoadedDeck | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [show, setShow] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const swipe = useRef<Pick<Touch, 'clientX' | 'clientY'> | null>(null);
  const [stage, setStage] = useState({ w: 0, h: 0 });
  const [cur, setCur] = useState(0);
  const curRef = useRef(0);
  curRef.current = cur;
  const fail = useRef(onFail);
  fail.current = onFail;
  const { zoom } = useDocZoom(scrollRef, contentRef, { disabled: !deck || show });

  useEffect(() => {
    const ctl = new AbortController();
    const host = slidesRef.current;
    /** this deck's Blob URLs: freed on close; one made after the close is freed at once */
    const urls: string[] = [];
    const own = (u: string): boolean => {
      if (ctl.signal.aborted) {
        URL.revokeObjectURL(u);
        return false;
      }
      urls.push(u);
      return true;
    };
    void (async () => {
      let data: ArrayBuffer;
      try {
        data = (await loadBytes(url, ctl.signal, undefined, VIEW_BYTES.pptx)).data;
      } catch (e) {
        if (!ctl.signal.aborted) fail.current(loadFailure(e));
        return;
      }
      try {
        // the kind by the first bytes and the unpacked size by the table of contents — before anything is unpacked
        const why = officeCheck(new Uint8Array(data), 'slides');
        if (why) return fail.current(why);
        const zip = await JSZip.loadAsync(data);
        if (ctl.signal.aborted) return;
        const parsed = await readDeck(
          {
            text: async (p) => {
              const f = zip.file(p);
              return f ? f.async('string') : null;
            },
          },
          ctl.signal,
        );
        if (ctl.signal.aborted || !host) return;
        if (parsed.slides.length === 0) return fail.current('в презентации нет слайдов');
        // the pictures, four at a time, each under a type checked by its bytes: a raster — a Blob URL of its own type,
        // an SVG — a data: URL (a Blob URL of an SVG is the board's origin: opened by itself, its scripts would run)
        const media = new Map<string, string | null>();
        await eachLimited([...mediaOf(parsed)], 4, async (p) => {
          const f = zip.file(p);
          if (!f || NEVER_DRAWN.has(p.slice(p.lastIndexOf('.') + 1).toLowerCase()) || ctl.signal.aborted) return void media.set(p, null);
          const bytes = await f.async('uint8array');
          if (ctl.signal.aborted) return;
          const plan = imagePlan(bytes.subarray(0, 2048));
          if (plan.kind === 'data') return void media.set(p, svgDataUrl(bytes));
          if (plan.type === 'application/octet-stream') return void media.set(p, null);
          const u = URL.createObjectURL(new Blob([bytes as BlobPart], { type: plan.type }));
          if (own(u)) media.set(p, u);
        });
        if (ctl.signal.aborted) return;
        host.textContent = '';
        for (const s of parsed.slides) {
          const frame = document.createElement('div');
          frame.className = s.hidden ? 'fv-slide-frame fv-slide-hidden' : 'fv-slide-frame';
          frame.style.width = `${parsed.w}px`;
          frame.style.height = `${parsed.h}px`;
          frame.setAttribute('aria-label', `Слайд ${s.number}${s.hidden ? ', скрыт при показе' : ''}`);
          frame.appendChild(drawSlide(s, parsed, (src) => media.get(src) ?? null));
          if (s.hidden) {
            // PowerPoint skips it in the show: said on the slide, at the board's size whatever the zoom
            const tag = document.createElement('span');
            tag.className = 'fv-slide-tag';
            tag.textContent = 'Скрыт при показе';
            frame.appendChild(tag);
          }
          host.appendChild(frame);
        }
        setDeck({ ...parsed, media: (src) => media.get(src) ?? null });
      } catch (e) {
        if (!ctl.signal.aborted) fail.current(readFailure(e, 'slides'));
      }
    })();
    return () => {
      ctl.abort();
      if (host) host.textContent = '';
      for (const u of urls) URL.revokeObjectURL(u);
    };
  }, [url]);

  useLayoutEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    const measure = () => setStage({ w: sc.clientWidth, h: sc.clientHeight });
    const ro = new ResizeObserver(measure);
    ro.observe(sc);
    measure();
    return () => ro.disconnect();
  }, []);

  const gap = touch ? PAGE_GAP_TOUCH : PAGE_GAP_PC;
  const fit = deck ? fitSlide(deck, stage, gap) : 1;
  const scale = fit * zoom;

  // the slide in view: the last one whose top passed a third of the stage
  const track = useCallback(() => {
    const sc = scrollRef.current;
    const host = slidesRef.current;
    if (!sc || !host) return;
    const top = sc.getBoundingClientRect().top;
    const tops = Array.from(host.children).map((c) => c.getBoundingClientRect().top - top);
    // at the very end the last slide counts even if it never reaches the line
    const end = sc.scrollTop > 0 && sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 2;
    // Even when several slides fit in portrait, jumping to the first must keep it current.
    const interval = tops.length > 1 ? tops[1] - tops[0] : sc.clientHeight;
    setCur(end && tops.length ? tops.length - 1 : currentSlide(tops, Math.min(sc.clientHeight, interval * 1.5)));
  }, []);
  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc || !deck || show) return;
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        track();
      });
    };
    sc.addEventListener('scroll', onScroll, { passive: true });
    track();
    return () => {
      sc.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [deck, track, scale, show]);

  const slides = deck?.slides ?? [];
  const hasNotes = slides.some((s) => s.notes);
  const toggle = (kind: Panel) => setPanel(panel === kind ? null : kind);

  function go(index: number) {
    const i = show ? showIndex(slides, index) : index;
    if (!slides[i]) return;
    curRef.current = i;
    setCur(i);
    if (panel !== 'notes') setPanel(null);
    if (show) {
      dialog.current?.focus({ preventScroll: true });
      return;
    }
    const sc = scrollRef.current;
    const frame = slidesRef.current?.children[i];
    if (!sc || !frame) return;
    sc.scrollTop += frame.getBoundingClientRect().top - sc.getBoundingClientRect().top - gap;
    sc.focus({ preventScroll: true });
  }
  const step = (d: -1 | 1) => go(slideStep(slides, curRef.current, d, show));
  function present(from: number) {
    const i = showIndex(slides, from);
    if (i < 0) return;
    setPanel(null);
    curRef.current = i;
    setCur(i);
    setShow(true);
    if (!dialog.current?.open) dialog.current?.showModal();
  }
  function leave() {
    dialog.current?.close();
    setPanel(null);
    setShow(false);
  }

  useLayoutEffect(() => {
    if (deck && !show) go(curRef.current);
  }, [deck, show]);

  // Controls overlay a full-size slide. Moving the pointer, tapping, or using the keyboard reveals them.
  useEffect(() => {
    const host = dialog.current;
    if (!show || !host) return;
    let timer: ReturnType<typeof setTimeout>;
    const reveal = () => {
      clearTimeout(timer);
      host.classList.remove('idle');
      if (!panel) timer = setTimeout(() => host.classList.add('idle'), 3000);
    };
    const events = ['pointermove', 'pointerdown', 'keydown', 'focusin'];
    events.forEach((event) => host.addEventListener(event, reveal, true));
    reveal();
    return () => {
      clearTimeout(timer);
      events.forEach((event) => host.removeEventListener(event, reveal, true));
      host.classList.remove('idle');
    };
  }, [show, panel]);

  function key(e: KeyboardEvent) {
    if (!deck || e.ctrlKey || e.metaKey) return false;
    if (e.code === 'Escape') {
      if (panel) setPanel(null);
      else if (show) leave();
      else return false;
      return true;
    }
    if (e.shiftKey && e.code !== 'Space' && e.code !== 'F5') return false;
    if (e.code === 'KeyF' || e.code === 'F5') {
      if (!e.repeat) {
        if (show && e.code === 'KeyF') leave();
        else present(e.code === 'F5' && !e.shiftKey ? 0 : curRef.current);
      }
    } else if (e.code === 'KeyG') toggle('grid');
    else if (e.code === 'KeyN' && hasNotes) toggle('notes');
    else if (e.code === 'Home') go(0);
    else if (e.code === 'End') go(slides.length - 1);
    else if (e.code === 'Space') step(e.shiftKey ? -1 : 1);
    else if (['ArrowDown', 'ArrowRight', 'PageDown'].includes(e.code)) step(1);
    else if (['ArrowUp', 'ArrowLeft', 'PageUp'].includes(e.code)) step(-1);
    else return false;
    return true;
  }
  useDocumentKeys(scrollRef, key);
  useDocumentKeys(dialog, key);

  const controls = deck && <DocumentBar inline={show}>
    <Counter unit="слайд" current={cur} total={slides.length} onGo={go} />
    <button className="btn ghost" onClick={() => show ? leave() : present(cur)} disabled={showIndex(slides, 0) < 0}
      title={show ? 'Вернуться в ленту (Esc)' : 'С текущего слайда (F или Shift+F5), с начала (F5)'}>
      {show ? 'Лента' : <><IcPlay size={16} />Показ</>}
    </button>
    <button className="btn ghost" aria-pressed={panel === 'grid'} title="Обзор слайдов (G)" aria-label="Обзор слайдов"
      onClick={() => toggle('grid')}><IcBoard /></button>
    {hasNotes && <button className="btn ghost" aria-pressed={panel === 'notes'} title="Заметки докладчика (N)"
      onClick={() => toggle('notes')}>Заметки</button>}
    <button className="btn ghost" aria-pressed={panel === 'list'} title="Содержание" aria-label="Содержание"
      onClick={() => toggle('list')}><IcList /></button>
    <CopyButton label="Копировать текст слайда" text={() =>
      (show ? dialog.current?.querySelector<HTMLElement>('.fv-pptx-screen .fv-slide') :
        slidesRef.current?.children[cur]?.querySelector<HTMLElement>('.fv-slide'))?.innerText ?? ''} />
  </DocumentBar>;
  const popup = deck && panel && <aside className={`fv-reader-panel fv-pptx-${panel}`}>
    <div className="fv-reader-row">
      {panel === 'notes' ? 'Заметки докладчика' : panel === 'list' ? 'Содержание' : 'Обзор слайдов'}
      <button className="btn ghost" aria-label="Закрыть панель" onClick={() => setPanel(null)}><IcClose /></button>
    </div>
    {panel === 'notes' ? <p key={cur}>{slides[cur].notes || 'У этого слайда нет заметок'}</p> :
      <div className="fv-pptx-entries">
        {slides.map((slide, i) => <button key={i} className="btn ghost" aria-current={i === cur}
          disabled={show && slide.hidden} onClick={() => go(i)}>
          {panel === 'grid' && <Drawing deck={deck} index={i} thumbnail />}
          <span>{i + 1}. {slide.title || 'Слайд'} {slide.hidden && <strong>Скрыт</strong>}</span>
        </button>)}
      </div>}
  </aside>;

  return (
    <div className="fv-fill fv-office fv-pptx">
      {!show && controls}
      <dialog tabIndex={-1} className="fv-pptx-show" aria-label="Показ слайдов" ref={dialog} onClose={(e) => e.stopPropagation()} onCancel={(e) => {
        e.preventDefault();
        if (panel) setPanel(null);
        else leave();
      }}>
        {show && deck && <>
          {controls}
          <div className="fv-pptx-screen"
            onTouchStart={(e) => { swipe.current = e.touches.length === 1 ? e.touches[0] : null; }}
            onTouchCancel={() => { swipe.current = null; }}
            onTouchEnd={(e) => {
              const start = swipe.current;
              swipe.current = null;
              const end = e.changedTouches[0];
              if (!start || !end) return;
              const d = slideSwipe(start.clientX, end.clientX - start.clientX, end.clientY - start.clientY);
              if (d) step(d);
            }}>
            <Drawing deck={deck} index={cur} />
          </div>
          <div className="fv-reader-row">
            <button className="btn ghost icon" aria-label="Предыдущий слайд" onClick={() => step(-1)}><IcChevronLeft /></button>
            {(() => {
              const done = slides.slice(0, cur + 1).filter((s) => !s.hidden).length;
              const all = slides.filter((s) => !s.hidden).length;
              const pct = all > 0 ? Math.min(100, Math.max(0, (done / all) * 100)) : 0;
              return (
                <div className="fv-pptx-progress" role="progressbar" aria-label="Ход показа" aria-valuemin={0} aria-valuemax={all} aria-valuenow={done}>
                  <span style={{ width: `${pct}%` }} />
                </div>
              );
            })()}
            <button className="btn ghost icon" aria-label="Следующий слайд" onClick={() => step(1)}><IcChevronRight /></button>
          </div>
          {popup}
        </>}
      </dialog>
      {!show && popup}
      {!deck && (
        <div className="fv-wait fv-office-wait">
          <IcSpinner size={16} className="spin" />
          Открываю презентацию…
        </div>
      )}
      <div ref={scrollRef} tabIndex={0} className="fv-scroll fv-office-scroll" onDoubleClick={(e) => {
        const frame = (e.target as Element).closest('.fv-slide-frame');
        if (frame && slidesRef.current && !(e.target as Element).closest('a')) {
          present(Array.from(slidesRef.current.children).indexOf(frame));
        }
      }} aria-busy={!deck || undefined}>
        <div className="fv-office-center">
          <div ref={contentRef} className="fv-office-content">
            {/* the slides at the zoom; the gaps — the screen's gap at «100 %», growing with the zoom */}
            <div
              ref={slidesRef}
              className="fv-office-zoom fv-slides"
              style={
                deck
                  ? ({
                      zoom: scale,
                      padding: `${gap / fit}px`,
                      rowGap: `${(gap * 2) / fit}px`,
                      paddingBottom: Math.max(gap / fit, stage.h / scale - deck.h - gap / scale),
                      // the board's own marks on a slide (the hidden slide's tag) keep their size under the zoom
                      '--fv-unzoom': 1 / scale,
                    } as CSSProperties)
                  : { visibility: 'hidden' }
              }
            />
          </div>
        </div>
      </div>
    </div>
  );
}

function Drawing({ deck, index, thumbnail = false }: { deck: LoadedDeck; index: number; thumbnail?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = ref.current;
    if (!host) return;
    if (!thumbnail) return fitDrawing(host, deck, index, deck.media);
    let release: (() => void) | undefined;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) release ??= fitDrawing(host, deck, index, deck.media);
      else {
        release?.();
        release = undefined;
      }
    }, { root: host.closest('.fv-reader-panel'), rootMargin: '120px' });
    observer.observe(host);
    return () => {
      observer.disconnect();
      release?.();
    };
  }, [deck, index, thumbnail]);
  return <div ref={ref} className="fv-pptx-drawing" aria-hidden={thumbnail || undefined}
    style={thumbnail ? { aspectRatio: `${deck.w} / ${deck.h}` } : undefined} />;
}
