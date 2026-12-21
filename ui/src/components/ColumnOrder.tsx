import { useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type Ref } from 'react';
import type { TaskStatus } from '@shared/api';
import { IcCheck, IcOrder } from '../icons2';
import { COLUMN_ORDERS, ORDER_BY, ORDER_DESC, ORDER_GROUP_LABEL, ORDER_LABEL, orderTitle, type ColumnOrder, type OrderBy } from '../lib/order';
import { setColumnOrder, useStore } from '../store';

/** Air kept between the menu and the board's lower edge (the board clips what sticks out). */
const MENU_AIR = 8;

/** The head button as drawn (the showcase draws it without the store): the glyph of the column's order. */
export function OrderButtonView({ order, open = false, btnRef, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { order: ColumnOrder; open?: boolean; btnRef?: Ref<HTMLButtonElement> }) {
  const title = orderTitle(order);
  return (
    <button ref={btnRef} className={`order-btn${open ? ' on' : ''}${className ? ` ${className}` : ''}`} title={title} aria-label={title} aria-haspopup="menu" aria-expanded={open} {...rest}>
      <IcOrder by={ORDER_BY[order]} desc={ORDER_DESC[order]} size={16} />
    </button>
  );
}

/** The menu's items: two groups — by what — with two orders each; the current one carries the check. */
export function OrderMenuItems({ current, onChoose, hover }: { current: ColumnOrder; onChoose?: (o: ColumnOrder) => void; hover?: ColumnOrder }) {
  const group = (by: OrderBy) => (
    <div role="group" aria-label={ORDER_GROUP_LABEL[by]}>
      <div className="order-group-label" aria-hidden="true">
        {ORDER_GROUP_LABEL[by]}
      </div>
      {COLUMN_ORDERS.filter((o) => ORDER_BY[o] === by).map((o) => (
        <button key={o} className={`item${o === current ? ' current' : ''}${o === hover ? ' is-hover' : ''}`} role="menuitemradio" aria-checked={o === current} onClick={() => onChoose?.(o)}>
          <IcOrder by={by} desc={ORDER_DESC[o]} />
          <span className="main">
            <span>{ORDER_LABEL[o]}</span>
          </span>
          {o === current && <IcCheck size={16} className="check" />}
        </button>
      ))}
    </div>
  );
  return (
    <>
      {group('time')}
      <div className="sep" />
      {group('number')}
    </>
  );
}

/**
 * The order of a board column (ui/design/card-order.md): a 32 px button at the right of its head; a click opens the four orders.
 * A choice sorts the column at once — its cards glide to their places (FLIP) — and shows it from the top.
 */
export function ColumnOrderButton({ status }: { status: TaskStatus }) {
  const order = useStore((s) => s.order[status]);
  const [open, setOpen] = useState(false);
  const [maxH, setMaxH] = useState<number | undefined>(undefined);
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // the board clips what sticks out of it: in a low window the menu scrolls inside instead of losing its lower items
  useLayoutEffect(() => {
    if (!open) {
      setMaxH(undefined);
      return;
    }
    const board = wrap.current?.closest('.board');
    const b = btn.current?.getBoundingClientRect();
    const m = menu.current;
    if (!board || !b || !m) return;
    const room = Math.floor(board.getBoundingClientRect().bottom - b.bottom - 4 - MENU_AIR);
    setMaxH(m.offsetHeight > room ? Math.max(0, room) : undefined);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);
  const choose = (o: ColumnOrder) => {
    setOpen(false);
    btn.current?.focus(); // the item goes with the menu; the keyboard stays on the button
    if (o === order) return;
    // a new order is read from its top: the column scrolls there first, so the cards glide from where they are seen
    // (on a phone the section holds all three columns side by side: the one in view is not inert)
    const body = wrap.current?.closest('.col')?.querySelector<HTMLElement>('.col-body:not([inert])');
    if (body && body.scrollTop > 0) body.scrollTop = 0;
    setColumnOrder(status, o);
  };
  return (
    // the head of «Отменённые» folds the column on a click: nothing of the button reaches it
    <div className="menu-wrap col-order" ref={wrap} onClick={(e) => e.stopPropagation()}>
      <OrderButtonView order={order} open={open} btnRef={btn} onClick={() => setOpen((v) => !v)} />
      {open && (
        <div className="menu sm order-menu" role="menu" aria-label="Порядок карточек" ref={menu} style={maxH !== undefined ? { maxHeight: maxH, overflowY: 'auto' } : undefined}>
          <OrderMenuItems current={order} onChoose={choose} />
        </div>
      )}
    </div>
  );
}
