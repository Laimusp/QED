import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { IcChevronLeft, IcChevronRight, IcClose, IcDownload, IcLink, IcMinus, IcMore, IcPlus } from '../../../icons2';
import { copyText } from '../../../remote/browser';
import { useMedia } from '../../useMedia';
import type { FileFormat } from '../fileview';
import { typingTarget, useNoPageZoom, ViewerContext, type ViewerApi, type ZoomControls } from './useZoom';
import { shortcuts, viewerKey } from './viewerKeys';
import { downloadUrl, preload, shareFile, type Preview } from './viewerFiles';

interface Props {
  name: string;
  meta?: string;
  format: FileFormat;
  touch: boolean;
  index: number;
  count: number;
  path?: string;
  url: string;
  size?: number;
  photo?: boolean;
  neighbour(i: number): Preview;
  onIndex(i: number): void;
  onClose(): void;
  download?(): void;
  actions?: ReactNode;
  children: ReactNode;
}

/** Keep pointer events inside the portal. Unhandled Esc needs to bubble to the Mac window guard. */
export function ViewerDialog({
  name,
  meta,
  format,
  touch,
  index,
  count,
  path,
  url,
  size,
  photo,
  neighbour,
  onIndex,
  onClose,
  download,
  actions,
  children,
}: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const stageKey = useRef<((e: KeyboardEvent) => boolean) | null>(null);
  const [tools, setTools] = useState<HTMLElement | null>(null);
  const [status, setStatus] = useState<HTMLElement | null>(null);
  const [zoom, setZoom] = useState<ZoomControls | null>(null);
  const [layer, setLayer] = useState<'menu' | 'help' | null>(null);
  const [message, setMessage] = useState('');
  const [sharing, setSharing] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  useNoPageZoom(zoomRef);
  const many = count > 1;
  const narrow = useMedia('(max-width: 900px)');
  const compact = narrow || touch;
  const doc = !['image', 'video', 'audio'].includes(format);
  const side = !compact && !doc;
  const latest = useRef({ onIndex, index, count });
  latest.current = { onIndex, index, count };
  const swipe = useCallback((step: -1 | 1) => {
    const current = latest.current;
    if (current.count < 2) return;
    setLayer(null);
    ref.current?.focus({ preventScroll: true });
    current.onIndex((current.index + step + current.count) % current.count);
  }, []);
  const close = useCallback(() => ref.current?.close(), []);
  const help = useCallback(() => setLayer((l) => (l === 'help' ? null : 'help')), []);
  const notify = useCallback((text: string) => {
    setMessage(text);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setMessage(''), 1900);
  }, []);
  const api = useMemo<ViewerApi>(
    () => ({ tools, status, setZoom, stageKey, swipe, touch, close, many, notify, help }),
    [tools, status, swipe, touch, close, many, notify, help],
  );

  useLayoutEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement;
    if (!dialog.open) dialog.showModal();
    dialog.focus();
    return () => {
      if (timer.current) clearTimeout(timer.current);
      if (opener instanceof HTMLElement && opener.isConnected && !dialog.contains(opener)) opener.focus({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    setLayer(null);
    setMessage('');
  }, [url, compact]);

  const prev = many ? neighbour((index + count - 1) % count) : null;
  const next = count > 2 ? neighbour((index + 1) % count) : null;
  useEffect(() => (prev ? preload(prev) : undefined), [prev?.url, prev?.format]);
  useEffect(() => (next ? preload(next) : undefined), [next?.url, next?.format]);

  // A menu above a stage owns Esc even if a document (e.g. an archive) listens in capture.
  useLayoutEffect(() => {
    if (!layer) return;
    const dismiss = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || !ref.current?.open) return;
      if (CSS.supports('selector(select:open)') && ref.current.querySelector('select:open')) return;
      e.preventDefault();
      e.stopPropagation();
      setLayer(null);
      ref.current.focus();
    };
    window.addEventListener('keydown', dismiss, true);
    return () => window.removeEventListener('keydown', dismiss, true);
  }, [layer]);

  const save = download ?? (() => downloadUrl(url, name));
  const arrow = (step: -1 | 1) => {
    const Icon = step === -1 ? IcChevronLeft : IcChevronRight;
    const label = photo ? (step === -1 ? 'Предыдущая картинка' : 'Следующая картинка') : step === -1 ? 'Предыдущий файл' : 'Следующий файл';
    return (
      <button
        type="button"
        className={`btn icon ghost pv-btn${side ? (step === -1 ? ' pv-prev' : ' pv-next') : ''}`}
        title={`${label} (Shift + ${step === -1 ? '←' : '→'})`}
        aria-label={label}
        onClick={() => swipe(step)}
      >
        <Icon />
      </button>
    );
  };
  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      className={`pic-view file-view fv-f-${format}${touch ? ' touch' : ''}${compact ? ' fv-compact' : ''}${doc ? ' fv-doc-mode' : ''}${format === 'html' ? ' fv-page-mode' : ''}`}
      aria-label={many ? `${name}, ${index + 1} из ${count}` : name}
      onClose={(e) => {
        e.stopPropagation();
        onClose();
      }}
      onCancel={(e) => {
        e.stopPropagation();
        if (layer) {
          e.preventDefault();
          setLayer(null);
        }
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        const target = e.target as Element;
        if (target === e.currentTarget || target.classList.contains('pv-stage')) close();
        if (layer === 'menu' && target.closest('.fv-actions button, .fv-actions a') && !target.closest('.fv-help-btn')) {
          setLayer(null);
          if (target.closest('.fv-actions')?.contains(document.activeElement)) ref.current?.focus();
        }
      }}
      onKeyDownCapture={(e) => {
        const k = e.nativeEvent;
        if (k.isComposing || k.keyCode === 229 || k.defaultPrevented) return;
        const action = viewerKey(format, k);
        if (!action || (typingTarget(k.target) && !(k.target as HTMLElement).matches('.ss-sink, .pv-head select'))) return;
        if (action !== 'help' && (!many || layer)) return;
        e.preventDefault();
        e.stopPropagation();
        if (action === 'help') {
          if (!k.repeat) help();
        } else swipe(action);
      }}
      onKeyDown={(e) => {
        const k = e.nativeEvent;
        // A local preview is a React child of the composer. Its Ctrl+S must never stash the draft.
        // Stage save handlers run in document capture. Esc still bubbles to the Mac window guard.
        if (k.code === 'KeyS' && k.ctrlKey && !k.altKey && !k.shiftKey && !k.metaKey) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (layer || k.defaultPrevented || k.isComposing || k.keyCode === 229) return;
        if (k.code === 'Space' && (e.target as Element).closest('.pv-head button, .pv-head a')) return;
        if (stageKey.current?.(k)) e.preventDefault();
      }}
    >
      <div className="pv-head">
        <div className="fv-title">
          <span className="fv-name" title={name}>
            {name}
          </span>
          {(zoom?.dimensions || meta) && <span className="pv-meta">{zoom?.dimensions ?? meta}</span>}
        </div>
        {many && (
          <span className="pv-count">
            {index + 1} / {count}
          </span>
        )}
        <span className="spacer" />
        <div className="fv-indicators">
          <span className="fv-status" ref={setStatus} />
          {compact && format === 'html' && zoom && zoom.percent !== 100 && (
            <button type="button" className="btn ghost fv-reset" onClick={zoom.reset} aria-label="Сбросить масштаб">
              {zoom.percent}% <IcClose size={14} />
            </button>
          )}
        </div>
        {many && !side && (
          <>
            {arrow(-1)}
            {arrow(1)}
          </>
        )}
        {compact && (
          <button
            type="button"
            className="btn icon ghost pv-btn"
            aria-label="Действия с файлом"
            aria-expanded={layer === 'menu'}
            onClick={() => setLayer(layer === 'menu' ? null : 'menu')}
          >
            <IcMore />
          </button>
        )}
        <div className={`fv-actions${layer === 'menu' ? ' open' : ''}`}>
          <div className="fv-tools" ref={setTools} />
          {zoom && (!touch || format === 'image') && (
            <span className="fv-zoom" role="group" aria-label="Масштаб">
              <button type="button" className="btn icon ghost" onClick={zoom.zoomOut} aria-label="Уменьшить" title="Уменьшить (Ctrl −)">
                <IcMinus size={16} />
              </button>
              <button
                type="button"
                className="btn ghost fv-zoom-pct"
                onClick={zoom.actual ?? zoom.reset}
                title={zoom.actual ? 'Исходный размер (1) / Вписать (0)' : 'Сбросить масштаб (Ctrl 0)'}
              >
                {zoom.percent} %
              </button>
              <button type="button" className="btn icon ghost" onClick={zoom.zoomIn} aria-label="Увеличить" title="Увеличить (Ctrl +)">
                <IcPlus size={16} />
              </button>
            </span>
          )}
          {actions}
          {path && !touch && (
            <button
              type="button"
              className="btn ghost fv-save"
              title="Копировать путь"
              aria-label="Копировать путь"
              onClick={() => void copyText(path).then((ok) => notify(ok ? 'Путь скопирован' : 'Не удалось скопировать путь'))}
            >
              <IcLink size={16} />
              {compact && 'Копировать путь'}
            </button>
          )}
          {touch && (
            <button
              type="button"
              className="btn ghost fv-save"
              disabled={sharing}
              onClick={() => {
                setSharing(true);
                void shareFile(url, name, size ?? 0, save).finally(() => setSharing(false));
              }}
            >
              Поделиться
            </button>
          )}
          <button type="button" className="btn ghost fv-save" onClick={save} aria-label="Скачать" title={`Скачать ${name}`}>
            <IcDownload size={16} />
            <span className="fv-save-word">Скачать</span>
          </button>
          <button type="button" className="btn ghost fv-help-btn" onClick={help} title="Сочетания клавиш (?)" aria-label="Сочетания клавиш">
            {compact ? 'Сочетания клавиш' : '?'}
          </button>
        </div>
        <button type="button" className="btn icon ghost pv-btn" onClick={close} title="Закрыть (Esc)" aria-label="Закрыть">
          <IcClose />
        </button>
      </div>
      <div className="pv-stage">
        {many && side && arrow(-1)}
        <ViewerContext.Provider value={api}>{children}</ViewerContext.Provider>
        {many && side && arrow(1)}
      </div>
      {layer && (
        <div
          className="fv-shade"
          onClick={() => {
            setLayer(null);
            ref.current?.focus();
          }}
        />
      )}
      {layer === 'help' && (
        <section className="fv-help" aria-label="Сочетания клавиш">
          <div>
            <strong>Сочетания клавиш</strong>
            <button type="button" className="btn ghost icon" onClick={help} aria-label="Закрыть подсказку">
              <IcClose />
            </button>
          </div>
          {shortcuts(format, many).map(([keys, label]) => (
            <div key={keys}>
              <kbd>{keys}</kbd>
              <span>{label}</span>
            </div>
          ))}
        </section>
      )}
      {message && (
        <div className="fv-message" role="status">
          {message}
        </div>
      )}
    </dialog>
  );
}
