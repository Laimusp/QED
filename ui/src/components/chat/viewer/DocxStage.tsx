/**
 * A Word document in the viewer (T-309, ui/design/chat-files.md §«Просмотрщик»): docx-preview lays it out as pages —
 * white paper on the dark stage, headers and footers, footnotes, pictures, tables; the text is real (Ctrl+F finds it,
 * it is selected and copied). «100 %» — a page as wide as the stage, never past its own size (A4 on a phone comes down to
 * the screen's width, on a PC it is Word's 100 %); a pinch, Ctrl + the wheel and «− +» zoom it (CSS `zoom`: the letters
 * are laid out anew, sharp at any zoom). The library's styles are scoped by its class and live inside the stage; a
 * document's embedded font never replaces a font of the board.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { IcSpinner } from '../../../icons2';
import '../../../styles/viewer-office.css';
import { blobUrlsIn, loadFailure, officeCheck, readFailure, stripBoardFonts, wordLineHeight, wordLineHeights } from './officeDocx';
import { UNSAFE_ELEMENTS, eachLimited, imagePlan, linkAction, svgDataUrl } from './officeMedia';
import { PAGE_GAP_PC, PAGE_GAP_TOUCH, fitPage } from './officeFit';
import { loadBytes, type StageProps } from './stage';
import { VIEW_BYTES } from '../fileview';
import { useDocZoom, useViewer } from './useZoom';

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
  const { zoom } = useDocZoom(scrollRef, contentRef, { disabled: pageW === 0 });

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
        const { renderAsync } = await import('docx-preview');
        if (ctl.signal.aborted || !body || !styles) return;
        await renderAsync(data, body, styles, {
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
          renderComments: false,
          renderChanges: false,
          // an «alt chunk» is an HTML page inside the file: docx-preview puts it in an <iframe> without a sandbox,
          // its scripts would run as the board — never drawn
          renderAltChunks: false,
          useBase64URL: false,
          experimental: false,
        });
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
        setPageW(Math.max(...pages.map((p) => p.offsetWidth)));
      } catch (e) {
        if (!ctl.signal.aborted) fail.current(readFailure(e, 'word'));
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
  const scale = fit * zoom;
  const ready = pageW > 0;

  return (
    <div className="fv-fill fv-office fv-docx">
      {!ready && (
        <div className="fv-wait fv-office-wait">
          <IcSpinner size={16} className="spin" />
          Открываю документ…
        </div>
      )}
      <div ref={scrollRef} className="fv-scroll fv-office-scroll" aria-busy={!ready || undefined}>
        <div className="fv-office-center">
          <div ref={contentRef} className="fv-office-content">
            {/* the pages at the zoom: the gap around them is the screen's gap at «100 %» and grows with the zoom */}
            <div className="fv-office-zoom" style={ready ? { zoom: scale, padding: `${gap / fit}px` } : { visibility: 'hidden' }}>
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
