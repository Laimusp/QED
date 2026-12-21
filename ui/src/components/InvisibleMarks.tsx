/**
 * T-151: where a text field's invisible characters stand (lib/invisible.ts;
 * ui/design/settings.md §«Модели со своими инструкциями»).
 * The field keeps them in its value but draws them with no width, so a person takes them for lost. A
 * layer over the field holds the same text in no color, each run of invisible characters a thin upright line where it
 * stands. Typing, selection and the caret stay the field's own — the layer takes no pointer; it follows the field's box,
 * font and scroll. Nothing invisible — no layer.
 *
 * The layer is a sibling of the field: both are placed by the same nearest positioned ancestor, the field's
 * `offsetParent` (the profile form sets `position: relative`).
 */
import { useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import { splitInvisible } from '../lib/invisible';

/** The field's properties the text's lines depend on, copied onto the layer at every placing (a CSS change follows) */
const COPIED = [
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-stretch',
  'font-variant',
  'font-feature-settings',
  'font-variation-settings',
  'font-kerning',
  'font-optical-sizing',
  'line-height',
  'letter-spacing',
  'word-spacing',
  'tab-size',
  'text-indent',
  'text-transform',
  'text-align',
  'direction',
  'white-space',
  'overflow-wrap',
  'word-break',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
] as const;

/** The layer onto the field's inner box (inside the border, without the scroll bar), in its font, at its scroll. */
function place(field: HTMLTextAreaElement, layer: HTMLDivElement): void {
  const cs = getComputedStyle(field);
  for (const p of COPIED) layer.style.setProperty(p, cs.getPropertyValue(p));
  layer.style.top = `${field.offsetTop + field.clientTop}px`;
  layer.style.left = `${field.offsetLeft + field.clientLeft}px`;
  layer.style.width = `${field.clientWidth}px`;
  layer.style.height = `${field.clientHeight}px`;
  layer.scrollTop = field.scrollTop;
  layer.scrollLeft = field.scrollLeft;
}

export function InvisibleMarks({ field, text }: { field: RefObject<HTMLTextAreaElement | null>; text: string }) {
  const layer = useRef<HTMLDivElement>(null);
  const pieces = useMemo(() => splitInvisible(text), [text]);
  const shown = pieces.some((p) => p.hidden);
  // the field resizes (its height follows the text, the window, the form's head wrapping) and scrolls
  useLayoutEffect(() => {
    const f = field.current;
    const l = layer.current;
    if (!shown || !f || !l) return;
    const again = () => place(f, l);
    const scroll = () => {
      l.scrollTop = f.scrollTop;
      l.scrollLeft = f.scrollLeft;
    };
    f.addEventListener('scroll', scroll);
    const watch = new ResizeObserver(again);
    watch.observe(f);
    if (f.offsetParent) watch.observe(f.offsetParent);
    return () => {
      f.removeEventListener('scroll', scroll);
      watch.disconnect();
    };
  }, [field, shown]);
  // a new text: the field's height and scroll may have changed with it
  useLayoutEffect(() => {
    if (field.current && layer.current) place(field.current, layer.current);
  }, [field, pieces]);
  if (!shown) return null;
  return (
    <div ref={layer} className="invisible-marks" aria-hidden="true">
      {pieces.map((p, i) =>
        p.hidden ? (
          <span key={i} className="inv">
            {p.text}
          </span>
        ) : (
          p.text
        ),
      )}
      {/* a field shows a line after a last line end; a block — not without something on it */}
      {' '}
    </div>
  );
}
