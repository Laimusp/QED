/**
 * The right button on an item of the chat's feed (T-212, ui/design/chat-rewind.md): a menu at the pointer — «Откатить
 * сюда» on an item of Claude's, «Откатить до этого сообщения» on the person's — that opens the rewind's confirmation over
 * the field (RewindMenu). The item under the menu is lit (`.ce.ctx`), as a card under its menu. While Claude works the
 * item is there but not to press, with the reason under it. Closed by the choice, a press elsewhere (the right button on
 * another item opens that one's), Esc, a scroll of the feed, a resize, leaving the window.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChatItem } from '@shared/api';
import { IcHistory } from '../../icons2';
import { pointMenuPlace } from '../../lib/menu';
import { useAgentWho } from './env';
import { isClaudeItem } from './rewind';

export interface RewindPointAt {
  x: number;
  y: number;
  item: ChatItem;
  /** the entry of the feed it was opened on: lit while the menu is open */
  el: HTMLElement | null;
}

/** Why the item cannot be pressed now (the line under it); `who` — «Claude», «Codex» (T-229). */
export const rewindLater = (who: string) => `когда ${who} закончит ход или получит ответ`;

export function RewindPoint({ at, can, onPick, onClose }: { at: RewindPointAt; can: boolean; onPick: (item: ChatItem) => void; onClose: () => void }) {
  const menu = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<ReturnType<typeof pointMenuPlace> | null>(null);
  const claude = isClaudeItem(at.item);
  const who = useAgentWho();

  // measured as drawn, placed before the first paint (CardActions.tsx does the same)
  useLayoutEffect(() => {
    const m = menu.current;
    if (!m) return;
    setPlace(pointMenuPlace({ width: window.innerWidth, height: window.innerHeight }, at, { width: m.offsetWidth, height: m.offsetHeight }));
  }, [at]);

  useEffect(() => {
    at.el?.classList.add('ctx');
    return () => at.el?.classList.remove('ctx');
  }, [at]);

  useEffect(() => {
    const inside = (t: EventTarget | null) => t instanceof Node && !!menu.current?.contains(t);
    const onDown = (e: PointerEvent) => {
      if (!inside(e.target)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    // the feed scrolls under the menu: the item leaves the pointer
    const onScroll = (e: Event) => {
      if (!inside(e.target)) onClose();
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
    };
  }, [at, onClose]);

  return (
    <div
      ref={menu}
      className={`menu sm ctx-menu${place?.up ? ' up' : ''}`}
      role="menu"
      aria-label="Откат разговора"
      style={{ left: place?.left ?? 0, top: place?.top ?? 0, ...(place?.maxH !== undefined ? { maxHeight: place.maxH, overflowY: 'auto' } : {}) }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button
        type="button"
        className="item"
        role="menuitem"
        disabled={!can}
        onClick={() => {
          onClose();
          onPick(at.item);
        }}
      >
        <IcHistory />
        <span className="main">
          <span>{claude ? 'Откатить сюда' : 'Откатить до этого сообщения'}</span>
          <span className="sub">{!can ? rewindLater(who) : claude ? `всё после этого уйдёт из разговора и из памяти ${who}` : 'оно и всё после него уйдут, текст вернётся в поле'}</span>
        </span>
      </button>
    </div>
  );
}
