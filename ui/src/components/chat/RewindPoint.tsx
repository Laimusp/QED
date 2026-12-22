/**
 * The rewind menu on an item of the chat's feed (T-212 right button, T-355 touch double-tap, ui/design/chat-rewind.md):
 * a menu at the pointer or tap — «Откатить сюда» on an item of the agent, «Откатить до этого сообщения» on the person's
 * — that opens the rewind's confirmation over the field (RewindMenu). The item under the menu is lit (`.ce.ctx`), as a
 * card under its menu. While the agent works the item is there but not to press, with the reason under it. On touch
 * (`at.touch`), a transparent `.menu-shield` catches taps and swipes outside the menu, placement follows
 * `visibleViewport` with `PHONE_EDGE`, and the triggering second tap's delayed synthetic click is swallowed. Closed by
 * the choice, a press elsewhere (the right button on another item opens that one's), Esc, a scroll of the feed, a
 * desktop resize, or leaving the window.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChatItem } from '@shared/api';
import { IcHistory } from '../../icons2';
import { DOUBLE_TAP_SWALLOW_MS } from '../../lib/doubletap';
import { PHONE_EDGE, pointMenuPlace, visibleViewport } from '../../lib/menu';
import { SWIPE_SLOP } from '../../lib/swipe';
import { useAgentWho } from './env';
import { isClaudeItem } from './rewind';

/** Vertical gap (px) between a touch double-tap point and the opened rewind menu so the finger clears the item. */
const TOUCH_MENU_GAP = 8;

export interface RewindPointAt {
  x: number;
  y: number;
  item: ChatItem;
  /** the entry of the feed it was opened on: lit while the menu is open */
  el: HTMLElement | null;
  /** opened by a touch double-tap (T-355): shield underneath, visualViewport + PHONE_EDGE placement, click swallow */
  touch?: boolean;
  /** bumped on each open so reopening at the same coordinates still remounts cleanly */
  seq?: number;
}

/** Why the item cannot be pressed now (the line under it); `who` — «Claude», «Codex», «Antigravity» (T-229, T-249). */
export const rewindLater = (who: string) => `когда ${who} закончит ход или получит ответ`;

export function RewindPoint({ at, can, onPick, onClose }: { at: RewindPointAt; can: boolean; onPick: (item: ChatItem) => void; onClose: () => void }) {
  const menu = useRef<HTMLDivElement>(null);
  const shield = useRef<HTMLDivElement>(null);
  const shieldDown = useRef<{ x: number; y: number } | null>(null);
  const swallowUntil = useRef<number>(at.touch ? Date.now() + DOUBLE_TAP_SWALLOW_MS : 0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [place, setPlace] = useState<ReturnType<typeof pointMenuPlace> | null>(null);
  const claude = isClaudeItem(at.item);
  const who = useAgentWho();

  // measured as drawn, placed before the first paint (CardActions.tsx and AgentLaunchMenu.tsx do the same)
  useLayoutEffect(() => {
    const m = menu.current;
    if (!m) return;
    const measure = () => {
      const size = { width: m.offsetWidth, height: m.scrollHeight + m.offsetHeight - m.clientHeight };
      if (at.touch) {
        setPlace(pointMenuPlace(visibleViewport(window), at, size, { bottomEdge: PHONE_EDGE, offsetY: TOUCH_MENU_GAP, centerX: true }));
      } else {
        setPlace(pointMenuPlace({ width: window.innerWidth, height: window.innerHeight }, at, size));
      }
    };
    measure();
    if (!at.touch) return;
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('scroll', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('scroll', measure);
    };
  }, [at]);

  useEffect(() => {
    at.el?.classList.add('ctx');
    return () => at.el?.classList.remove('ctx');
  }, [at]);

  useEffect(() => {
    const inside = (t: EventTarget | null) => t instanceof Node && !!menu.current?.contains(t);
    const onDown = (e: PointerEvent) => {
      // any fresh real pointer press ends the post-double-tap synthetic click swallow immediately
      swallowUntil.current = 0;
      // the shield under a touch menu closes it on its own click/swipe: closed at press, the tap's click would hit what lies under it
      if (e.target instanceof Node && shield.current?.contains(e.target)) return;
      if (!inside(e.target)) onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      swallowUntil.current = 0;
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      onCloseRef.current();
    };
    // the feed scrolls under the menu: the item leaves the pointer
    const onScroll = (e: Event) => {
      if (!inside(e.target)) onCloseRef.current();
    };
    const close = () => onCloseRef.current();
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('scroll', onScroll, true);
    if (!at.touch) window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('scroll', onScroll, true);
      if (!at.touch) window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, [at]);

  const swallowClick = () => Date.now() <= swallowUntil.current;

  return (
    <>
      {at.touch && (
        <div
          ref={shield}
          className="menu-shield"
          aria-hidden="true"
          onPointerDown={(e) => {
            swallowUntil.current = 0;
            shieldDown.current = { x: e.clientX, y: e.clientY };
          }}
          onPointerUp={(e) => {
            const d = shieldDown.current;
            shieldDown.current = null;
            if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) >= SWIPE_SLOP) onCloseRef.current();
          }}
          onPointerCancel={() => {
            if (!shieldDown.current) return;
            shieldDown.current = null;
            onCloseRef.current();
          }}
          onClick={(e) => {
            e.stopPropagation();
            if (swallowClick()) {
              e.preventDefault();
              return;
            }
            onCloseRef.current();
          }}
          onDoubleClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (Date.now() <= swallowUntil.current) return;
            onCloseRef.current();
          }}
        />
      )}
      <div
        ref={menu}
        className={`menu sm ctx-menu${place?.up ? ' up' : ''}`}
        role="menu"
        aria-label="Откат разговора"
        style={{ left: place?.left ?? 0, top: place?.top ?? 0, ...(place?.maxH !== undefined ? { maxHeight: place.maxH, overflowY: 'auto' } : {}) }}
        onDoubleClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <button
          type="button"
          className="item"
          role="menuitem"
          disabled={!can}
          onClick={(e) => {
            if (swallowClick()) {
              e.preventDefault();
              e.stopPropagation();
              return;
            }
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
    </>
  );
}
