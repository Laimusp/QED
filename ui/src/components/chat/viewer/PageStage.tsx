import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { IcChevronDown, IcChevronUp, IcCopy, IcRetry, IcSpinner } from '../../../icons2';
import { copyText } from '../../../remote/browser';
import { highlight } from '../highlight';
import { StageTools, type StageProps } from './stage';
import { preparePageHtml } from './pagezoom';
import { useStageKey, useViewer, useZoomControls } from './useZoom';
import { zoomPercent } from './zoom';
import './page.css';

const WIDTHS = [0, 390, 768];
function lastWidth() {
  try {
    const n = Number(localStorage.getItem('qed.page.width'));
    return WIDTHS.includes(n) ? n : 0;
  } catch {
    return 0;
  }
}

export default function PageStage({ file, url, onFail }: StageProps) {
  const { close, swipe, status, notify, help } = useViewer();
  const [html, setHtml] = useState<string | null>(null);
  const [source, setSource] = useState(false);
  const [width, setWidth] = useState(lastWidth);
  const [version, setVersion] = useState(0);
  const [errors, setErrors] = useState<string[]>([]);
  const [zoom, setZoom] = useState(1);
  const frame = useRef<HTMLIFrameElement>(null);
  const reload = useCallback(() => {
    if (frame.current === document.activeElement) frame.current?.closest('dialog')?.focus();
    setHtml(null);
    setErrors([]);
    setZoom(1);
    setVersion((v) => v + 1);
  }, []);
  const copy = (text: string) => void copyText(text).then((ok) => notify?.(ok ? 'Скопировано' : 'Не удалось скопировать'));

  useEffect(() => {
    const ctl = new AbortController();
    fetch(url, { signal: ctl.signal, cache: 'no-store' })
      .then((r) => (r.ok ? r.text() : Promise.reject()))
      .then((text) => {
        if (!ctl.signal.aborted) setHtml(text);
      })
      .catch(() => {
        if (!ctl.signal.aborted) onFail('не удалось загрузить страницу');
      });
    return () => ctl.abort();
  }, [url, version, onFail]);

  // Only accept the current opaque frame. Its messages are data, never URLs, markup or arbitrary key events.
  useLayoutEffect(() => {
    const receive = (e: MessageEvent) => {
      const iframe = frame.current;
      if (!iframe || !iframe.contentWindow || e.source !== iframe.contentWindow || e.origin !== 'null') return;
      const { qedViewer, value } = e.data ?? {};
      if (qedViewer === 'error') {
        if (typeof value === 'string') setErrors((old) => (old.length >= 100 ? old : [...old, value.slice(0, 512)]));
      } else if (qedViewer === 'zoom') {
        if (Number.isFinite(value) && value >= 0.25 && value <= 5) setZoom(value);
      } else if (!source && document.activeElement === iframe) {
        if (qedViewer === 'escape') close();
        if (qedViewer === 'prev') swipe(-1);
        if (qedViewer === 'next') swipe(1);
        if (qedViewer === 'reload') reload();
        if (qedViewer === 'help') {
          iframe.closest('dialog')?.focus();
          help?.();
        }
      }
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [source, close, swipe, reload, help]);

  useStageKey((e) => {
    if (e.code !== 'KeyR' || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return false;
    if (!e.repeat) reload();
    return true;
  });
  const scale = (value: number) => frame.current?.contentWindow?.postMessage({ qedViewer: 'scale', value }, '*');
  useZoomControls(source || html === null ? null : zoomPercent(zoom), {
    zoomIn: () => scale(1),
    zoomOut: () => scale(-1),
    reset: () => scale(0),
  });
  const srcDoc = useMemo(() => (html === null ? '' : preparePageHtml(html)), [html]);
  return (
    <>
      <StageTools>
        <button
          type="button"
          className="btn ghost fv-save"
          onClick={() => setSource(!source)}
          title={source ? 'Показать страницу' : 'Исходный код HTML'}
          aria-pressed={source}
        >
          {source ? 'Страница' : 'Код HTML'}
        </button>
        {!source && (
          <select
            className="page-width"
            aria-label="Ширина страницы"
            value={width}
            onChange={(e) => {
              setWidth(Number(e.target.value));
              try {
                localStorage.setItem('qed.page.width', e.target.value);
              } catch {
                /* optional */
              }
            }}
          >
            <option value="0">Полный</option>
            <option value="390">Телефон 390</option>
            <option value="768">Планшет 768</option>
          </select>
        )}
        <button type="button" className="btn ghost fv-save" onClick={reload} title="Обновить (Ctrl+R)" aria-label="Обновить">
          <IcRetry size={16} />
          <span className="fv-save-word">Обновить</span>
        </button>
      </StageTools>
      {status &&
        errors.length > 0 &&
        createPortal(
          <button type="button" className="btn ghost page-errors" onClick={() => copy(errors.join('\n'))} title="Скопировать ошибки страницы">
            Ошибки ({errors.length}
            {errors.length === 100 ? '+' : ''})
          </button>,
          status,
        )}
      {html === null ? (
        <div className="fv-wait">
          <IcSpinner size={16} className="spin" />
          Загружаю страницу…
        </div>
      ) : (
        <>
          <div className="page-canvas" hidden={source}>
            <iframe
              ref={frame}
              key={version}
              className="fv-page"
              title={file.name}
              style={{ width: width || '100%' }}
              sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals"
              referrerPolicy="no-referrer"
              srcDoc={srcDoc}
            />
          </div>
          {source && <PageSource text={html} copy={() => copy(html)} />}
        </>
      )}
    </>
  );
}

/** Search the original string, keeping only the current hit in the DOM even for very large pages. */
function PageSource({ text, copy }: { text: string; copy(): void }) {
  const [query, setQuery] = useState('');
  const [start, setStart] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const mark = useRef<HTMLElement>(null);
  const code = useMemo(
    () =>
      highlight(text, 'html').map((r, i) =>
        r.t ? (
          <span key={i} className={`sx-${r.t}`}>
            {r.s}
          </span>
        ) : (
          r.s
        ),
      ),
    [text],
  );
  const find = (back: boolean) => {
    if (!query) return;
    const i = back ? (start > 0 ? text.lastIndexOf(query, start - 1) : -1) : text.indexOf(query, start + query.length);
    setStart(i >= 0 ? i : back ? text.lastIndexOf(query) : text.indexOf(query));
  };
  useEffect(() => {
    mark.current?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [start, query]);
  useEffect(() => {
    const search = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyF' && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        input.current?.select();
      }
    };
    document.addEventListener('keydown', search);
    return () => document.removeEventListener('keydown', search);
  }, []);
  return (
    <div className="page-source cmd-code">
      <div className="page-search">
        <input
          ref={input}
          value={query}
          placeholder="Найти в коде"
          aria-label="Найти в коде"
          onChange={(e) => {
            const s = e.target.value;
            setQuery(s);
            setStart(s ? text.indexOf(s) : -1);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              find(e.shiftKey);
            }
            if (e.key === 'Escape' && query) {
              e.preventDefault();
              setQuery('');
              setStart(-1);
            }
          }}
        />
        {query && start < 0 && <span>Не найдено</span>}
        <button type="button" className="btn ghost icon" onClick={() => find(true)} aria-label="Предыдущее совпадение">
          <IcChevronUp />
        </button>
        <button type="button" className="btn ghost icon" onClick={() => find(false)} aria-label="Следующее совпадение">
          <IcChevronDown />
        </button>
        <button type="button" className="btn ghost icon" onClick={copy} aria-label="Копировать код HTML" title="Копировать код HTML">
          <IcCopy />
        </button>
      </div>
      <pre tabIndex={0}>
        {start < 0 ? (
          code
        ) : (
          <>
            {text.slice(0, start)}
            <mark ref={mark}>{query}</mark>
            {text.slice(start + query.length)}
          </>
        )}
      </pre>
    </div>
  );
}
