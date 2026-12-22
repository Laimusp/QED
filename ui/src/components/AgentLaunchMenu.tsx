import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { AgentKind } from '@shared/api';
import { AGENT_LABEL } from '@shared/labels';
import { IcPlay } from '../icons2';
import type { LaunchAgentChoice } from '../lib/agent';
import { LONG_PRESS_SWALLOW_MS } from '../lib/longpress';
import { MENU_GAP, anchorMenuPlace, pointMenuPlace, visibleViewport } from '../lib/menu';
import { SWIPE_SLOP } from '../lib/swipe';
import { closeCardMenu, useStore } from '../store';

/** Where an agent launch context menu opened: `x`, `y` — the pointer; `keys` — opened from the keyboard (Shift+F10). */
export interface AgentMenuAt {
  x: number;
  y: number;
  keys: boolean;
  /** bumped on each open so a second right-click at the same coordinates still re-measures cleanly */
  seq: number;
  /**
   * Opened from a touch long-press on a phone button (T-325): position anchored above `trigger` (`anchorMenuPlace`
   * inside `visualViewport`) with a full-screen `.menu-shield` underneath so tapping outside cannot hit controls below.
   */
  anchor?: boolean;
  /** Active touch pointer that triggered the long-press: its release and delayed click must not dismiss the menu. */
  pointerId?: number;
}

let menuSeq = 0;

/**
 * Turns a `contextmenu` event on a button or empty list area into the menu's opening point (T-289, T-304), matching
 * `Card.tsx`: a finger's long press (`touch`) keeps the browser's menu; Shift+F10 / the menu key has no pointer and
 * opens under the element with the first item focused. Returns null when nothing should open (touch, disabled, or no agents).
 */
export function openAgentMenuFromEvent(e: MouseEvent<HTMLElement>, enabled: boolean): AgentMenuAt | null {
  if (!enabled) return null;
  const pointer = (e.nativeEvent as Partial<PointerEvent>).pointerType;
  if (pointer === 'touch') return null;
  e.preventDefault();
  closeCardMenu();
  // Chromium can send Shift+F10 with pointerType "mouse" and the button's screen coordinates.
  const keys = e.button === -1 || pointer === '' || (e.clientX === 0 && e.clientY === 0);
  const box = e.currentTarget.getBoundingClientRect();
  return keys
    ? { x: Math.round(box.left), y: Math.round(box.bottom + MENU_GAP), keys, seq: ++menuSeq }
    : { x: e.clientX, y: e.clientY, keys, seq: ++menuSeq };
}

/**
 * Opens the agent menu anchored to a phone button after a touch long-press (T-325). Returns null when disabled or the
 * button is missing.
 */
export function openAgentMenuFromAnchor(el: HTMLElement | null, enabled: boolean, pointerId?: number): AgentMenuAt | null {
  if (!enabled || !el) return null;
  closeCardMenu();
  const box = el.getBoundingClientRect();
  return {
    x: Math.round(box.right),
    y: Math.round(box.top),
    keys: false,
    seq: ++menuSeq,
    anchor: true,
    ...(pointerId !== undefined ? { pointerId } : {}),
  };
}

export interface AgentLaunchMenuProps {
  at: AgentMenuAt | null;
  choices: readonly LaunchAgentChoice[];
  disabled?: boolean;
  trigger: RefObject<HTMLElement | null>;
  onPick: (agent: AgentKind) => void;
  onClose: () => void;
  /** Optional menu heading (`.menu-label`), e.g. «Новый чат без задачи» / «Новый чат без проекта» (T-304). */
  heading?: string;
  /** Accessible menu label; defaults to «Запустить задачу с агентом». */
  ariaLabel?: string;
  /** Item text for each agent; defaults to «В работу с <agent>». */
  itemLabel?: (agent: AgentKind) => string;
  /** Item icon; defaults to `<IcPlay />`. */
  icon?: ReactNode;
  /** Render into `document.body` via portal so sheets with higher z-index / overflow cannot clip or cover the menu (T-325). */
  portal?: boolean;
  /** Raise z-index above phone sheets (`.ps-sheet`, z-index 61) and below toasts (100). */
  overSheet?: boolean;
}

const defaultItemLabel = (agent: AgentKind): string => `В работу с ${AGENT_LABEL[agent]}`;

/**
 * Context menu for one-off agent launch (T-289 «В работу», T-304 new chat in «Сессии» / «+», T-325 phone long-press):
 * offers every installed session agent with the same placement (`pointMenuPlace` / `anchorMenuPlace`, `.menu.sm.ctx-menu`)
 * as a queued card's menu.
 */
export function AgentLaunchMenu({ at, choices, disabled, trigger, onPick, onClose, heading, ariaLabel, itemLabel, icon, portal, overSheet }: AgentLaunchMenuProps) {
  if (!at || !choices.length) return null;
  return (
    <AgentLaunchMenuBox
      key={at.seq}
      at={at}
      choices={choices}
      disabled={disabled}
      trigger={trigger}
      onPick={onPick}
      onClose={onClose}
      heading={heading}
      ariaLabel={ariaLabel}
      itemLabel={itemLabel}
      icon={icon}
      portal={portal}
      overSheet={overSheet}
    />
  );
}

function AgentLaunchMenuBox({
  at,
  choices,
  disabled,
  trigger,
  onPick,
  onClose,
  heading,
  ariaLabel = 'Запустить задачу с агентом',
  itemLabel = defaultItemLabel,
  icon = <IcPlay />,
  portal = false,
  overSheet = false,
}: Omit<AgentLaunchMenuProps, 'at'> & { at: AgentMenuAt }) {
  const view = useStore((s) => s.view);
  const menu = useRef<HTMLDivElement>(null);
  const shield = useRef<HTMLDivElement>(null);
  const shieldDown = useRef<{ x: number; y: number } | null>(null);
  const ignorePointer = useRef<number | null>(at.pointerId ?? null);
  const ignoreClickUntil = useRef<number>(0);
  const [place, setPlace] = useState<ReturnType<typeof pointMenuPlace> | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // close before paint if the board switched view (e.g. to «Сессии»)
  const firstView = useRef(view);
  useLayoutEffect(() => {
    if (view !== firstView.current) onCloseRef.current();
  }, [view]);

  // measured at (0, 0) before paint, then placed at the pointer or anchored above the phone button inside visualViewport
  useLayoutEffect(() => {
    const m = menu.current;
    if (!m) return;
    const measure = () => {
      const size = { width: m.offsetWidth, height: m.scrollHeight + m.offsetHeight - m.clientHeight };
      if (at.anchor) {
        const btn = trigger.current;
        if (!btn) {
          onCloseRef.current();
          return;
        }
        const rect = btn.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) {
          onCloseRef.current();
          return;
        }
        setPlace(anchorMenuPlace(visibleViewport(window), { top: rect.top, bottom: rect.bottom, right: rect.right }, size, { preferUp: true }));
        return;
      }
      const win = { width: window.innerWidth, height: window.innerHeight };
      setPlace(pointMenuPlace(win, at, size));
    };
    measure();
    if (at.keys) m.querySelector<HTMLButtonElement>('.item:not(:disabled)')?.focus({ preventScroll: true });
    if (!at.anchor) return;
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('scroll', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('scroll', measure);
    };
  }, [at, choices.length, trigger]);

  useEffect(() => {
    const inside = (t: EventTarget | null) => t instanceof Node && !!menu.current?.contains(t);
    const onDown = (e: PointerEvent) => {
      // the shield under a phone's menu closes it on its own click: closed at press, the tap's click would hit what lies under it
      if (e.target instanceof Node && shield.current?.contains(e.target)) return;
      if (!inside(e.target)) onCloseRef.current();
    };
    const onRelease = (e: PointerEvent) => {
      if (ignorePointer.current !== null && e.pointerId === ignorePointer.current) {
        ignorePointer.current = null;
        ignoreClickUntil.current = Date.now() + LONG_PRESS_SWALLOW_MS;
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // one Esc — one layer: keep a parent modal <dialog> (NewTaskSheet) or SessionPicker open when dismissing only this menu
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (inside(document.activeElement)) trigger.current?.focus({ preventScroll: true });
        onCloseRef.current();
        return;
      }
      const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
      if (!step || !(inside(document.activeElement) || document.activeElement === trigger.current)) return;
      e.preventDefault();
      const items = [...(menu.current?.querySelectorAll<HTMLButtonElement>('.item:not(:disabled)') ?? [])];
      const i = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = i < 0 ? (step > 0 ? 0 : items.length - 1) : (i + step + items.length) % items.length;
      items[next]?.focus();
    };
    const onScroll = (e: Event) => {
      const btn = trigger.current;
      if (e.target === document || (e.target instanceof Node && !inside(e.target) && !!btn && e.target.contains(btn))) onCloseRef.current();
    };
    const close = () => onCloseRef.current();
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('pointerup', onRelease, true);
    window.addEventListener('pointercancel', onRelease, true);
    if (!at.anchor) window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('pointerup', onRelease, true);
      window.removeEventListener('pointercancel', onRelease, true);
      if (!at.anchor) window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, [at, trigger]);

  const layerClass = overSheet ? ' over-sheet' : '';
  const content = (
    <>
      {at.anchor && (
        <div
          ref={shield}
          className={`menu-shield${layerClass}`}
          aria-hidden="true"
          onPointerDown={(e) => {
            if (ignorePointer.current !== null && e.pointerId === ignorePointer.current) return;
            ignorePointer.current = null;
            ignoreClickUntil.current = 0;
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
            if (ignorePointer.current !== null || Date.now() <= ignoreClickUntil.current) {
              e.preventDefault();
              return;
            }
            onCloseRef.current();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (ignorePointer.current !== null || Date.now() <= ignoreClickUntil.current) return;
            onCloseRef.current();
          }}
        />
      )}
      <div
        ref={menu}
        className={`menu sm ctx-menu${layerClass}${place?.up ? ' up' : ''}`}
        role="menu"
        aria-label={ariaLabel}
        style={{ left: place?.left ?? 0, top: place?.top ?? 0, ...(place?.maxH !== undefined ? { maxHeight: place.maxH, overflowY: 'auto' } : {}) }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        {heading && (
          <div className="menu-label" aria-hidden="true">
            {heading}
          </div>
        )}
        {choices.map(({ agent, isDefault }) => (
          <button
            key={agent}
            type="button"
            className="item"
            role="menuitem"
            disabled={disabled}
            onClick={() => {
              onClose();
              onPick(agent);
            }}
          >
            {icon}
            <span className="main">
              <span>{itemLabel(agent)}</span>
              {isDefault && <span className="sub">По умолчанию</span>}
            </span>
          </button>
        ))}
      </div>
    </>
  );
  return portal && typeof document !== 'undefined' ? createPortal(content, document.body) : content;
}
