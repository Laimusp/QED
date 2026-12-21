/**
 * A PowerPoint presentation in the viewer (T-309, ui/design/chat-files.md §«Просмотрщик»): its slides in a ribbon, one
 * under another — at «100 %» each slide whole on the stage (by the width on a phone held upright, by the height on a wide
 * screen); «слайд 2 / 10» in the head (as «стр. 2 / 10» of a PDF: not the viewer's own «2 / 4» of the files) counts the slide in view; ← → go to the previous and the next slide; a pinch, Ctrl + the
 * wheel and «− +» zoom (CSS `zoom`: the text of a slide is real text, sharp at any zoom, found by Ctrl+F).
 *
 * The slides are read by officePptx.ts (placeholders through their layout and master, the theme's colours and fonts,
 * tables, charts from their saved numbers, SmartArt's saved drawing) and drawn by officeSlides.ts with DOM calls only.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import JSZip from 'jszip';
import { IcSpinner } from '../../../icons2';
import '../../../styles/viewer-office.css';
import { loadFailure, officeCheck, readFailure } from './officeDocx';
import { eachLimited, imagePlan, svgDataUrl } from './officeMedia';
import { PAGE_GAP_PC, PAGE_GAP_TOUCH, currentSlide, fitSlide } from './officeFit';
import { readDeck, type Deck, type Fill, type Item } from './officePptx';
import { drawSlide } from './officeSlides';
import { loadBytes, StageTools, type StageProps } from './stage';
import { VIEW_BYTES } from '../fileview';
import { typingTarget, useDocZoom, useViewer } from './useZoom';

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
  const [deck, setDeck] = useState<{ w: number; h: number; n: number } | null>(null);
  const [stage, setStage] = useState({ w: 0, h: 0 });
  const [cur, setCur] = useState(0);
  const curRef = useRef(0);
  curRef.current = cur;
  const fail = useRef(onFail);
  fail.current = onFail;
  const { zoom } = useDocZoom(scrollRef, contentRef, { disabled: !deck });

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
        setDeck({ w: parsed.w, h: parsed.h, n: parsed.slides.length });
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
    const end = sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 2;
    setCur(end && tops.length ? tops.length - 1 : currentSlide(tops, sc.clientHeight));
  }, []);
  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc || !deck) return;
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
  }, [deck, track, scale]);

  /** Scrolls slide `i` to the top of the stage (its gap above it). */
  const go = useCallback(
    (i: number) => {
      const sc = scrollRef.current;
      const host = slidesRef.current;
      const n = deck?.n ?? 0;
      if (!sc || !host || n === 0) return;
      const k = Math.min(n - 1, Math.max(0, i));
      const frame = host.children[k] as HTMLElement | undefined;
      if (!frame) return;
      const top = sc.scrollTop + frame.getBoundingClientRect().top - sc.getBoundingClientRect().top - gap;
      const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      sc.scrollTo({
        top: Math.max(0, top),
        behavior: smooth ? 'smooth' : 'auto',
      });
      setCur(k);
    },
    [deck, gap],
  );

  // ← → : the previous and the next slide (the viewer leaves these keys to a document's stage)
  useEffect(() => {
    if (!deck) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || typingTarget(e.target)) return;
      // zoomed in wider than the stage: the arrows scroll the slide sideways, as in any page
      const sc = scrollRef.current;
      if (sc && sc.scrollWidth > sc.clientWidth + 1) return;
      e.preventDefault();
      go(curRef.current + (e.key === 'ArrowRight' ? 1 : -1));
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [deck, go]);

  return (
    <div className="fv-fill fv-office fv-pptx">
      {deck && (
        <StageTools>
          <span className="pv-count fv-slide-count" aria-live="polite" title="Соседний слайд: ← →">
            слайд {cur + 1} / {deck.n}
          </span>
        </StageTools>
      )}
      {!deck && (
        <div className="fv-wait fv-office-wait">
          <IcSpinner size={16} className="spin" />
          Открываю презентацию…
        </div>
      )}
      <div ref={scrollRef} className="fv-scroll fv-office-scroll" aria-busy={!deck || undefined}>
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
