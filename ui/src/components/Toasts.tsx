import { Component, createRef, useEffect } from 'react';
import { IcClose, IcNoticeError, IcNoticeInfo, IcNoticeOk, IcNoticeWarn } from '../icons2';
import { motionEase, motionMs, parseTranslate } from '../lib/motion';
import { refParts, toastParts } from '../lib/text';
import { dismissToast, holdToasts, useStore, type Toast } from '../store';

const MARK = { success: IcNoticeOk, info: IcNoticeInfo, warn: IcNoticeWarn, error: IcNoticeError } as const;

/** Task and record numbers in mono, as on the cards. */
function Refs({ text }: { text: string }) {
  return (
    <>
      {refParts(text).map((p, i) =>
        p.ref ? (
          <span className="ref" key={i}>
            {p.text}
          </span>
        ) : (
          p.text
        ),
      )}
    </>
  );
}

export interface ToastViewProps {
  level: Toast['level'];
  message: string;
  leaving?: boolean;
  /** the store's id: the stack finds the toast by it to glide it */
  id?: number;
  onClose?: () => void;
}

/** One toast (ui/design/notifications.md): the mark of its level, the title and the body of its text, «Закрыть». */
export function ToastView({ level, message, leaving, id, onClose }: ToastViewProps) {
  const Mark = MARK[level];
  const { title, body } = toastParts(message);
  return (
    <div className={`toast ${level}${leaving ? ' leaving' : ''}`} data-id={id}>
      <Mark className="mark" />
      <div className="text">
        <div className="title">
          <Refs text={title} />
        </div>
        {body && (
          <div className="body">
            <Refs text={body} />
          </div>
        )}
      </div>
      <button className="btn icon ghost sm close" onClick={onClose} title="Закрыть">
        <IcClose size={16} />
      </button>
    </div>
  );
}

interface StackProps {
  toasts: Toast[];
}

/**
 * The column of toasts. Before a commit it notes where each toast is; after it, a toast that moved (one next to it came
 * or went) glides from there by `translate` — the CSS rise and fade own `transform` and `opacity` (ui/design/notifications.md).
 * The pointer over the column stops the toasts' time.
 */
class Stack extends Component<StackProps> {
  private root = createRef<HTMLDivElement>();
  private glides = new WeakMap<HTMLElement, Animation>();

  private items(): HTMLElement[] {
    return this.root.current ? [...this.root.current.querySelectorAll<HTMLElement>(':scope > .toast[data-id]')] : [];
  }

  getSnapshotBeforeUpdate(): Map<string, number> {
    return new Map(this.items().map((el) => [el.dataset.id!, el.getBoundingClientRect().top]));
  }

  componentDidUpdate(_p: StackProps, _s: unknown, seen: Map<string, number>): void {
    const duration = motionMs('--t-slow');
    if (!duration) return; // prefers-reduced-motion: tokens.css zeroes the durations
    // read pass: where each toast rests now (a running glide shifts what is seen)
    const moves: Array<[HTMLElement, number]> = [];
    for (const el of this.items()) {
      const was = seen.get(el.dataset.id!);
      if (was === undefined) continue; // a new one rises in by itself
      const off = this.glides.has(el) ? parseTranslate(getComputedStyle(el).translate).y : 0;
      const dy = was - (el.getBoundingClientRect().top - off);
      if (Math.abs(dy) >= 1) moves.push([el, dy]);
    }
    // write pass
    const easing = motionEase();
    for (const [el, dy] of moves) {
      this.glides.get(el)?.cancel();
      const anim = el.animate([{ translate: `0px ${dy}px` }, { translate: '0px 0px' }], { duration, easing });
      this.glides.set(el, anim);
      const done = () => {
        if (this.glides.get(el) === anim) this.glides.delete(el);
      };
      anim.onfinish = done;
      anim.oncancel = done;
    }
  }

  render() {
    return (
      <div
        className="toasts"
        ref={this.root}
        role="status"
        aria-live="polite"
        onPointerEnter={() => holdToasts('hover', true)}
        onPointerLeave={() => holdToasts('hover', false)}
      >
        {this.props.toasts.map((t) => (
          <ToastView key={t.id} id={t.id} level={t.level} message={t.message} leaving={t.leaving} onClose={() => dismissToast(t.id)} />
        ))}
      </div>
    );
  }
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  const empty = !toasts.length;
  // the board out of sight (minimised, another tab, a window over it): a toast waits there to be seen
  useEffect(() => {
    const sync = () => holdToasts('hidden', document.visibilityState === 'hidden');
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      // the column goes (the server was switched off) maybe under the pointer: no hold outlives it
      holdToasts('hidden', false);
      holdToasts('hover', false);
    };
  }, []);
  // the last one closed under the pointer: no pointerleave comes after it, the hold must not outlive the column
  useEffect(() => {
    if (empty) holdToasts('hover', false);
  }, [empty]);
  // the column stays when empty: a live region present before its text is read out when the text comes
  return <Stack toasts={toasts} />;
}
