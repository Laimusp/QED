import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { IcChevronDown, IcChevronUp, IcClose, IcCopy, IcSearch } from '../../../icons2';
import { copyText } from '../../../remote/browser';
import { parsePageInput } from './pdflayout';
import { PlayerSlider } from './PlayerSlider';
import { StageTools } from './stage';
import { typingTarget, useViewer, type DocZoom } from './useZoom';
import '../../../styles/viewer-pdf.css';

type Host = RefObject<HTMLElement | null>;

/** The scroller and the portal in the header belong to the same file dialog. Never listen on the board. */
export function useDocumentKeys(host: Host, handle: (e: KeyboardEvent) => boolean) {
  // Removing the focused button (for example after following a bookmark) can leave focus on body.
  useLayoutEffect(() => {
    const owner = host.current?.closest('dialog');
    if (owner?.open && document.activeElement === document.body && !owner.querySelector('dialog[open]')) {
      host.current?.focus({ preventScroll: true });
    }
  });
  const fn = useRef(handle);
  fn.current = handle;
  useEffect(() => {
    const owner = host.current?.closest('dialog');
    if (!owner) return;
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || !(e.target instanceof Element) || e.target.closest('dialog') !== owner) return;
      const shortcut = (e.code === 'KeyF' || e.code === 'KeyP') && (e.ctrlKey || e.metaKey);
      if (e.code !== 'Escape' && !shortcut &&
          (typingTarget(e.target) || e.target instanceof HTMLInputElement)) return;
      if (fn.current(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    owner.addEventListener('keydown', key, true);
    return () => owner.removeEventListener('keydown', key, true);
  }, [host]);
}

export function useNarrow(query: string) {
  const [yes, set] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const list = matchMedia(query);
    const update = () => set(list.matches);
    list.addEventListener('change', update);
    update();
    return () => list.removeEventListener('change', update);
  }, [query]);
  return yes;
}

/** A second row in the stage leaves the file actions and the close button reachable on small screens. */
export function DocumentBar({ children, inline }: { children: ReactNode; inline?: boolean }) {
  const compact = useNarrow('(max-width: 1330px)');
  const { touch } = useViewer();
  const bar = <div className="fv-reader-bar" role="group" aria-label="Навигация по документу">{children}</div>;
  return compact || touch || inline ? bar : <StageTools>{bar}</StageTools>;
}

interface CounterProps {
  current: number;
  total: number;
  unit?: 'стр.' | 'раздел' | 'слайд';
  label?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  onGo(index: number): void;
}

export function Counter({ current, total, unit = 'стр.', label, inputRef, onGo }: CounterProps) {
  const { touch } = useViewer();
  const sheet = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? String(current + 1);
  const n = parsePageInput(value, total);
  const title = unit === 'стр.' ? 'Номер страницы' : unit === 'слайд' ? 'Номер слайда' : 'Номер раздела';
  const go = (to: number) => {
    sheet.current?.close();
    setDraft(null);
    onGo(to - 1);
  };
  const input = (
    <input ref={inputRef} aria-label={title} aria-invalid={!n} inputMode="numeric" enterKeyHint="go" autoComplete="off"
      value={value} style={{ width: `${Math.max(3, String(total).length + 1)}ch` }}
      onFocus={(e) => e.currentTarget.select()} onChange={(e) => setDraft(e.target.value)}
      onBlur={() => { if (!touch) setDraft(null); }}
      onKeyDown={(e) => {
        if (!e.nativeEvent.isComposing && (e.code === 'Enter' || e.code === 'NumpadEnter' || e.key === 'Enter')) {
          e.preventDefault();
          if (n) go(n);
        } else if (e.code === 'Escape' && !touch) {
          e.preventDefault();
          setDraft(null);
          const root = e.currentTarget.closest('dialog');
          const target = root?.querySelector<HTMLElement>('.fv-scroll') ?? root;
          target?.focus({ preventScroll: true });
        }
      }} />
  );
  const tag = label && label !== String(current + 1) ? <span className="fv-reader-label" title={label}>{label}</span> : null;
  if (!touch) return <label className="fv-reader-count" title={`${title} · ${inputRef ? 'G, ' : ''}Enter`}>{unit} {input} / {total} {tag}</label>;
  return <>
    <button className="btn ghost" aria-label={`${title} ${current + 1} из ${total}`}
      onClick={() => { setDraft(String(current + 1)); sheet.current?.showModal(); }}>
      {unit} {current + 1} / {total} {tag}
    </button>
    <dialog className="fv-reader-sheet" ref={sheet} aria-label="Перейти" onClose={(e) => { e.stopPropagation(); setDraft(null); }}
      onClick={(e) => { if (e.target === e.currentTarget) sheet.current?.close(); }}>
      <div>
        <div className="fv-reader-row">
          <label>{title} {input} / {total}</label>
          <button className="btn ghost icon" aria-label="Закрыть" onClick={() => sheet.current?.close()}><IcClose /></button>
        </div>
        <PlayerSlider
          className="fv-sheet-slider"
          label="Выбрать номер"
          min={1}
          max={Math.max(1, total)}
          value={n ?? current + 1}
          step={1}
          snap={1}
          disabled={total <= 1}
          valueNow={n ?? current + 1}
          valueText={`${n ?? current + 1} из ${total}`}
          onChange={(v) => setDraft(String(v))}
        />
        <div className="fv-reader-row">
          <button className="btn ghost" onClick={() => go(1)}>В начало</button>
          <button className="btn ghost" onClick={() => go(total)}>В конец</button>
          <button className="btn primary" disabled={!n} onClick={() => n && go(n)}>Перейти</button>
        </div>
      </div>
    </dialog>
  </>;
}

export function CopyButton({ label, text }: { label: string; text(): string }) {
  const [status, set] = useState('');
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => set(''), 2000);
    return () => clearTimeout(timer);
  }, [status]);
  return <button className="btn ghost" aria-label={label} title={label} onClick={() => {
    const value = text().trim();
    if (!value) return set('Нет текста');
    void copyText(value).then((ok) => set(ok ? 'Скопировано' : 'Не скопировалось'));
  }}><IcCopy size={17} />{status && <span role="status">{status}</span>}</button>;
}

export function useFind(scroll: Host) {
  const field = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const close = () => {
    setOpen(false);
    setQuery('');
    setIndex(0);
    scroll.current?.focus({ preventScroll: true });
  };
  const show = () => {
    setOpen(true);
    field.current?.select();
    field.current?.focus();
  };
  const key = (e: KeyboardEvent) => {
    if (e.code === 'KeyF' && (e.ctrlKey || e.metaKey) && !e.shiftKey) show();
    else if (open && e.code === 'Escape') close();
    else return false;
    return true;
  };
  const button = <button className="btn ghost" aria-label="Найти" title="Найти (Ctrl+F)" aria-pressed={open}
    onClick={open ? close : show}><IcSearch size={18} /></button>;
  const bar = (count: number, progress?: string) => {
    const step = (d: number) => { if (count) setIndex((i) => (i + d + count) % count); };
    return open && <div className="fv-reader-find">
      <input ref={field} autoFocus aria-label="Поиск по документу" placeholder="Найти" enterKeyHint="search" value={query}
        onChange={(e) => { setQuery(e.target.value); setIndex(0); }}
        onKeyDown={(e) => {
          if (!e.nativeEvent.isComposing && (e.code === 'Enter' || e.code === 'NumpadEnter' || e.key === 'Enter')) {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          }
        }} />
      <span role="status">{count ? `${index + 1} из ${count}` : query.trim() && !progress ? 'Не найдено' : ''}
        {progress && <small>{progress}</small>}
      </span>
      <button className="btn ghost" aria-label="Предыдущее совпадение" disabled={!count} onClick={() => step(-1)}><IcChevronUp /></button>
      <button className="btn ghost" aria-label="Следующее совпадение" disabled={!count} onClick={() => step(1)}><IcChevronDown /></button>
      <button className="btn ghost" aria-label="Закрыть поиск" onClick={close}><IcClose /></button>
    </div>;
  };
  return { button, bar, key, query, index, resetIndex: () => setIndex(0) };
}

/** A plain drag on the paper pans. Text and links keep their native pointer actions. */
export function usePaperGestures(scroll: Host, content: Host, { zoom, setZoom }: DocZoom, disabled = false) {
  const point = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const p = point.current;
    const sc = scroll.current;
    const rect = content.current?.getBoundingClientRect();
    point.current = null;
    if (p && sc && rect) {
      sc.scrollLeft += rect.left + rect.width * p.left - p.x;
      sc.scrollTop += rect.top + rect.height * p.top - p.y;
    }
  }, [zoom, scroll, content]);
  useEffect(() => {
    const sc = scroll.current;
    if (disabled || !sc) return;
    const blocked = (e: Event) => e.target instanceof Element && e.target.closest('a,button,input,textarea,.fv-dx-comment-ref');
    const toggle = (x: number, y: number) => {
      const r = content.current?.getBoundingClientRect();
      if (!r?.width || !r.height) return;
      point.current = { x, y, left: (x - r.left) / r.width, top: (y - r.top) / r.height };
      setZoom(zoom > 1.05 ? 1 : 2);
    };
    let drag: { x: number; y: number; id: number } | null = null;
    const onText = (e: Event) => e.target instanceof Element &&
      e.target.closest('.textLayer span, .fv-dx p span, .fv-dx mark, .fv-dx ins, .fv-dx del');
    const down = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse' || zoom <= 1.05 || e.button !== 0 || blocked(e)) return;
      if (onText(e)) return;
      drag = { x: sc.scrollLeft + e.clientX, y: sc.scrollTop + e.clientY, id: e.pointerId };
      e.preventDefault();
      sc.setPointerCapture(e.pointerId);
    };
    const move = (e: PointerEvent) => {
      if (drag?.id !== e.pointerId) return;
      sc.scrollLeft = drag.x - e.clientX;
      sc.scrollTop = drag.y - e.clientY;
    };
    const end = () => { drag = null; };
    let tap: { x: number; y: number; time: number } | null = null;
    let start: Touch | null = null;
    let lastTouch = -Infinity;
    const beginTap = (e: TouchEvent) => {
      start = e.touches.length === 1 && !blocked(e) ? e.touches[0] : null;
      if (!start) tap = null;
    };
    const finishTap = (e: TouchEvent) => {
      const t = e.changedTouches[0];
      if (!start || !t || Math.hypot(start.clientX - t.clientX, start.clientY - t.clientY) > 10) return;
      lastTouch = performance.now();
      if (tap && lastTouch - tap.time < 320 && Math.hypot(tap.x - t.clientX, tap.y - t.clientY) < 30) {
        e.preventDefault();
        toggle(t.clientX, t.clientY);
        tap = null;
      } else tap = { x: t.clientX, y: t.clientY, time: lastTouch };
    };
    const dbl = (e: MouseEvent) => {
      if (performance.now() - lastTouch < 500 || blocked(e) || onText(e)) return;
      // A double click in the margin can select the nearest word even when the target is blank paper.
      const selection = window.getSelection();
      if (selection?.anchorNode && sc.contains(selection.anchorNode)) selection.removeAllRanges();
      toggle(e.clientX, e.clientY);
    };
    const ctl = new AbortController();
    const opts = { signal: ctl.signal };
    sc.addEventListener('dblclick', dbl, opts);
    sc.addEventListener('touchstart', beginTap, opts);
    sc.addEventListener('touchend', finishTap, { ...opts, passive: false });
    sc.addEventListener('pointerdown', down, opts);
    sc.addEventListener('pointermove', move, opts);
    sc.addEventListener('lostpointercapture', end, opts);
    return () => ctl.abort();
  }, [scroll, content, zoom, setZoom, disabled]);
}
