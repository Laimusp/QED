/**
 * The scrolling feed (ui/design/chat.md): it stays at the bottom while the person is there — new text, a call that opened,
 * the keyboard that came up do not take the last line away; scrolled up, it holds what is read in place (older pages
 * come in above it) and offers «Новые сообщения ↓». Shown anew it builds its newest entries only (`FIRST_ENTRIES`, T-080);
 * near the top it builds older ones it holds, then asks the server for older items.
 */
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type TouchEvent, type WheelEvent } from 'react';
import type { ChatAgent } from '@shared/api';
import { IcArrowDown } from '../../icons2';
import { firstShown, revealFrom, windowStart, type FeedEntry } from './feed';
import { FeedList } from './FeedList';
import { pullOf, stickAfterScroll, type ScrollSpot } from './scrollStick';

/** Closer than this to the top — older items are asked for. */
const OLDER_PX = 400;

/** The browser keeps the read line in place by itself when something above it changes size (Chrome, Firefox). */
const nativeAnchor = typeof CSS !== 'undefined' && CSS.supports?.('overflow-anchor', 'auto');

interface Anchor {
  id: string;
  /** px from the top of the visible area to the entry's top */
  off: number;
  /** last child index in `.chat-list` to check locally before binary search */
  idx: number;
}

/** The first entry whose bottom is below the top of the visible area: local check around the previous hit, then binary search. */
function findAnchor(el: HTMLElement, list: HTMLElement, hint = -1): Anchor | null {
  const kids = list.children;
  const len = kids.length;
  if (len === 0) return null;
  const top = el.scrollTop;
  let hit = -1;
  if (hint >= 0 && hint < len) {
    const cur = kids[hint] as HTMLElement;
    if (cur.offsetTop + cur.offsetHeight > top) {
      let j = hint;
      for (let step = 0; step < 4 && j > 0; step++) {
        const prev = kids[j - 1] as HTMLElement;
        if (prev.offsetTop + prev.offsetHeight > top) j--;
        else {
          hit = j;
          break;
        }
      }
      if (hit < 0 && j === 0) hit = 0;
    } else {
      for (let step = 1; step <= 4 && hint + step < len; step++) {
        const next = kids[hint + step] as HTMLElement;
        if (next.offsetTop + next.offsetHeight > top) {
          hit = hint + step;
          break;
        }
      }
    }
  }
  if (hit < 0) {
    let lo = 0;
    let hi = len - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const k = kids[mid] as HTMLElement;
      if (k.offsetTop + k.offsetHeight > top) {
        hit = mid;
        hi = mid - 1;
      } else lo = mid + 1;
    }
  }
  if (hit < 0) return null;
  const k = kids[hit] as HTMLElement;
  const id = k.dataset.id;
  return id ? { id, off: k.offsetTop - top, idx: hit } : null;
}

export interface ScrollerProps {
  entries: readonly FeedEntry[];
  agents: readonly ChatAgent[];
  /** older items exist; `onOlder` asks for them */
  more?: boolean;
  loadingOlder?: boolean;
  onOlder?: () => void;
  /** over the first entry: the start of the conversation, or the row of older items */
  top?: ReactNode;
  /** under the last entry: «Claude работает» */
  tail?: ReactNode;
  /** no entries */
  empty?: ReactNode;
  /** changes when another conversation is shown: the feed starts at its bottom again */
  resetKey: string;
  /** an agent's conversation (FeedList `inAgent`) */
  inAgent?: boolean;
  /** grows when the person sends: the feed goes to its bottom, where the message lands */
  stickKey?: number;
  /**
   * an entry that waits for the person (Claude's question or plan): when it comes and stands taller than the visible
   * part, the feed shows its top — the question itself, not only its last options under the field
   */
  focusId?: string;
  /** Floating element anchored inside `.chat-main` (e.g. compact cross-chat voice recorder / notice, T-422). */
  overlay?: ReactNode;
}

export function Scroller({ entries, agents, more = false, loadingOlder = false, onOlder, top, tail, empty, resetKey, inAgent = false, stickKey = 0, focusId, overlay }: ScrollerProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const col = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const anchor = useRef<Anchor | null>(null);
  /** the feed at the last scroll event: which way the next one went (scrollStick.ts) */
  const spot = useRef<ScrollSpot | null>(null);
  /** a finger on the feed: where its last step was counted, and whether it goes toward older entries */
  const finger = useRef<{ x: number; y: number; pull: boolean } | null>(null);
  const asked = useRef(false);
  const [away, setAway] = useState(false);
  const [fresh, setFresh] = useState(false);
  /**
   * The oldest entry built (`windowStart`): undefined — not decided yet (the feed is still empty: the snapshot of a chat
   * comes after its tab), null — all of them. Another conversation decides anew.
   */
  const [win, setWin] = useState<{ key: string; first: string | null | undefined }>({ key: resetKey, first: undefined });
  let first = win.key === resetKey ? win.first : undefined;
  if (first === undefined && entries.length > 0) first = firstShown(entries);
  /** how many entries were built: the start's fallback when its entry is gone from the feed */
  const built = useRef(0);
  const start = windowStart(entries, first ?? null, built.current, focusId);
  built.current = entries.length - start;
  // the start as an entry from now on: one gone from the feed or the waiting card moved it
  const pinned = first === undefined ? undefined : start > 0 ? entries[start].id : null;
  if (win.key !== resetKey || win.first !== pinned) setWin({ key: resetKey, first: pinned });
  const shownEntries = useMemo(() => (start > 0 ? entries.slice(start) : entries), [entries, start]);
  /** a step up asked and not built yet: one per render */
  const revealing = useRef(false);
  const reveal = () => {
    if (revealing.current) return;
    revealing.current = true;
    setWin({ key: resetKey, first: revealFrom(entries, start) });
  };
  const lastId = entries.length ? entries[entries.length - 1].id : '';
  const seen = useRef(lastId);
  /** the waiting entry already brought into view */
  const focused = useRef<string | undefined>(undefined);
  const live = useRef({ more, loadingOlder, onOlder, lastId, focusId, start, reveal });
  live.current = { more, loadingOlder, onOlder, lastId, focusId, start, reveal };
  const shown = useRef(resetKey);
  const sent = useRef(stickKey);
  if (shown.current !== resetKey || sent.current !== stickKey) {
    shown.current = resetKey;
    sent.current = stickKey;
    stuck.current = true;
    anchor.current = null;
    spot.current = null;
    seen.current = lastId;
  }

  const toBottom = () => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  /** Claude's waiting card, once: taller than the visible part — shown from its top (its question, not its last options). */
  const focusCard = (el: HTMLElement, ul: HTMLElement): void => {
    const id = live.current.focusId;
    if (!id || focused.current === id || !stuck.current || el.clientHeight === 0) return;
    const node = ul.querySelector<HTMLElement>(`:scope > [data-id="${CSS.escape(id)}"]`);
    if (!node) return;
    focused.current = id;
    if (node.offsetHeight <= el.clientHeight - 24) return;
    el.scrollTop = node.offsetTop - 12;
    stuck.current = false;
    anchor.current = findAnchor(el, ul);
    // the card is the newest thing and it is in view: nothing new below it
    seen.current = live.current.lastId;
    setAway(true);
  };

  /**
   * The person goes up from the bottom (a finger, the wheel): the feed lets go of it at once, before the first scroll
   * event — new lines of that moment do not take it back down under the finger (T-311).
   */
  const letGo = () => {
    const el = scroller.current;
    const ul = list.current;
    if (!el || !ul || !stuck.current || el.scrollHeight - el.clientHeight < 1) return;
    stuck.current = false;
    anchor.current = findAnchor(el, ul);
    setAway(true);
  };

  const onTouchStart = (e: TouchEvent<HTMLDivElement>) => {
    const t = e.touches[0];
    finger.current = e.touches.length === 1 && t ? { x: t.clientX, y: t.clientY, pull: false } : null;
  };
  const onTouchMove = (e: TouchEvent<HTMLDivElement>) => {
    const f = finger.current;
    const t = e.touches[0];
    if (!f || !t || e.touches.length !== 1) return;
    const step = pullOf(t.clientX - f.x, t.clientY - f.y);
    if (!step) return;
    f.x = t.clientX;
    f.y = t.clientY;
    f.pull = step === 'older';
    if (f.pull) letGo();
  };
  const onTouchEnd = (e: TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 0) finger.current = null;
  };
  const onWheel = (e: WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0 && !e.ctrlKey) letGo();
  };

  const onScroll = () => {
    const el = scroller.current;
    const ul = list.current;
    if (!el || !ul) return;
    const now: ScrollSpot = { dist: el.scrollHeight - el.scrollTop - el.clientHeight, height: el.scrollHeight, view: el.clientHeight };
    const atBottom = stickAfterScroll({ now, last: spot.current, stuck: stuck.current, pulling: !!finger.current?.pull });
    spot.current = now;
    stuck.current = atBottom;
    setAway(!atBottom);
    if (atBottom) {
      setFresh(false);
      seen.current = live.current.lastId;
    }
    anchor.current = atBottom ? null : findAnchor(el, ul, anchor.current?.idx ?? -1);
    const l = live.current;
    // the older entries held here first: the server is asked only when all of them are built
    if (el.scrollTop < OLDER_PX && l.start > 0) l.reveal();
    else if (el.scrollTop < OLDER_PX && l.more && !l.loadingOlder && !asked.current && l.onOlder) {
      asked.current = true;
      l.onOlder();
    }
  };

  // after every change of the feed: follow the bottom, or keep the read entry where it was
  useLayoutEffect(() => {
    const el = scroller.current;
    const ul = list.current;
    revealing.current = false;
    if (!el || !ul) return;
    if (!loadingOlder) asked.current = false;
    // hidden (a closed dock, the chat mounted before it opened): nothing to measure — the size observer settles the
    // feed when it shows; measured now it would stay at its top
    if (el.clientHeight === 0) return;
    if (stuck.current) toBottom();
    else if (anchor.current) {
      const node = ul.querySelector<HTMLElement>(`:scope > [data-id="${CSS.escape(anchor.current.id)}"]`);
      if (node) {
        const want = node.offsetTop - anchor.current.off;
        if (Math.abs(el.scrollTop - want) > 1) el.scrollTop = want;
      }
    }
    focusCard(el, ul);
    if (lastId !== seen.current) {
      if (stuck.current) seen.current = lastId;
      else setFresh(true);
    }
    if (stuck.current) {
      setAway(false);
      setFresh(false);
    }
  }, [entries, start, loadingOlder, more, lastId, stickKey, focusId]);

  // sizes change without a new entry: text that grows, a row opened, a picture of an entry laid out late, the keyboard
  useLayoutEffect(() => {
    const el = scroller.current;
    const ul = list.current;
    const box = col.current;
    if (!el || !ul || !box || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (el.clientHeight === 0) return;
      if (stuck.current) toBottom();
      else if (!nativeAnchor && anchor.current) {
        const node = ul.querySelector<HTMLElement>(`:scope > [data-id="${CSS.escape(anchor.current.id)}"]`);
        if (node) {
          const want = node.offsetTop - anchor.current.off;
          if (Math.abs(el.scrollTop - want) > 1) el.scrollTop = want;
        }
      }
      focusCard(el, ul);
    });
    ro.observe(el);
    ro.observe(box);
    return () => ro.disconnect();
  }, []);

  return (
    <div className="chat-main">
      <div
        className="chat-scroll"
        ref={scroller}
        onScroll={onScroll}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
        onWheel={onWheel}
      >
        <div className="chat-col" ref={col}>
          {start > 0 ? (
            <div className="chat-older">
              <button type="button" className="linklike dim" onClick={reveal}>
                Показать раньше
              </button>
            </div>
          ) : (
            top
          )}
          {entries.length === 0 && empty}
          <div className="chat-list" ref={list}>
            <FeedList entries={shownEntries} agents={agents} inAgent={inAgent} />
          </div>
          {tail}
        </div>
      </div>
      {away &&
        (fresh ? (
          <button
            type="button"
            className="chat-pill"
            onClick={() => {
              stuck.current = true;
              toBottom();
            }}
          >
            Новые сообщения
            <IcArrowDown size={16} />
          </button>
        ) : (
          <button
            type="button"
            className="chat-down"
            title="К последнему сообщению"
            aria-label="К последнему сообщению"
            onClick={() => {
              stuck.current = true;
              toBottom();
            }}
          >
            <IcArrowDown size={16} />
          </button>
        ))}
      {overlay}
    </div>
  );
}
