import { agentOf } from '@shared/api';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { AGENT_LABEL, SESSION_STATE_LABEL, SESSIONS_ORDER_LABEL, type SessionsOrder } from '@shared/labels';
import { CHAT_BUSY, closeTabAsking, exclusive, goToSession, moveBusy, moveChat, openChat, updateSessionOrder } from '../actions';
import { IcCheck, IcClose, IcFolders, IcGroups, IcPlus, IcState } from '../icons2';
import { agentWho, chatAgentChoices, glyphTitle as agentGlyphTitle } from '../lib/agent';
import { newChatHint } from '../lib/dockplace';
import {
  DRAG_THRESHOLD,
  autoScrollDelta,
  groupAtY,
  groupDragBounds,
  insertLineY,
  insertSlot,
  measureRows,
  neighborShift,
  rubberClamp,
  slotInGroup,
  targetDy,
  type RowRect,
} from '../lib/draglist';
import { dropdownMenuPlace } from '../lib/menu';
import { motionEase, motionMs, parseTranslate, planVerticalFlip, type FlipItemInput } from '../lib/motion';
import { moveItem, withPins } from '../lib/projects';
import { SESSIONS_ORDERS, clampSessListWidth, movableRow, moveWaitText, sessionBlocks, type SessBlock, type SessRow } from '../lib/sessionlist';
import { ageText, shownLabel, shownSince, shownState } from '../lib/sessionstate';
import { askText, chatTitle } from '../lib/text';
import { activateTab, isLive, sessionsById, setSessListWidth, setSessionsAll, setSessionsOrder, tasksById, useStore } from '../store';
import { terminals } from '../terminals';
import { AgentLaunchMenu, openAgentMenuFromEvent, type AgentMenuAt } from './AgentLaunchMenu';
import { useNow } from './Board';
import { ANALYSIS_HINT } from './Kind';
import { PastChats } from './PastChats';
import { WinterWorld } from './Winter';
import { useLiveChatVoice } from './chat/Voice';
import { clock as voiceClock } from '../voice/audio';
import { useWindowWidth } from './useMedia';

/** Empty area of the «Сессии» list (T-304): anywhere in `.sess-rows` except a session row or a group heading. */
export function isEmptySessionTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const raw = target as { closest?: (s: string) => unknown; parentElement?: { closest?: (s: string) => unknown } | null };
  const el = typeof raw.closest === 'function' ? raw : raw.parentElement;
  return !!el && typeof el.closest === 'function' && !el.closest('.sess-row, .sess-proj');
}

/**
 * «Сессии» (T-108, ui/design/sessions.md), the left column: the tabs of the panel as rows — state, number, «А» of an
 * analysis and title of the task (a chat — its name or time), how long it is in its state at the right; under it what
 * Claude asks while it waits for you, who looks while it waits for its second opinion (T-180), else its state. A click
 * shows the session in the middle and its task on the right; × stops and closes it. On top — the order of the list
 * (by state, by projects, in one run — T-180), «все проекты» (T-112: the other projects' live sessions too; their rows —
 * no ×, a click goes there), a new chat and the past ones. Right-clicking empty space in the list or «+» opens the
 * agent menu for a new chat (T-304). The list is as wide as dragged by its right edge. By projects a chat is dragged
 * onto another project or «Без проекта» (T-200, `useChatDrag`).
 */
export function SessionList() {
  const dock = useStore((s) => s.dock);
  const sessions = useStore((s) => s.sessions);
  const tasks = useStore((s) => s.tasks);
  const mergeWaits = useStore((s) => s.mergeWaits);
  const releases = useStore((s) => s.releases);
  const merging = useStore((s) => s.merging);
  const flash = useStore((s) => s.flash);
  const chatOpening = useStore((s) => s.busy.has(CHAT_BUSY));
  const all = useStore((s) => s.sessionsAll);
  const order = useStore((s) => s.sessionsOrder);
  const saved = useStore((s) => s.sessListWidth);
  const repo = useStore((s) => s.repo);
  const away = useStore((s) => s.away);
  const opened = useStore((s) => s.projectOrder);
  const pinned = useStore((s) => s.projects.pinned);
  const sessionOrder = useStore((s) => s.sessionOrder);
  const settings = useStore((s) => s.settings);
  const liveVoice = useLiveChatVoice();
  const liveVoiceSessionId = liveVoice.phase !== 'idle' ? (liveVoice.source?.sessionId ?? null) : null;
  const liveVoiceLabel =
    liveVoice.phase === 'recording'
      ? 'Идёт запись'
      : liveVoice.phase === 'starting'
        ? liveVoice.showStartingLabel
          ? 'Включаю микрофон…'
          : 'Микрофон'
        : '';
  const liveVoiceClock = liveVoice.phase === 'recording' ? voiceClock(liveVoice.secs) : '';
  const looseNew = settings?.settings.chat_loose === true;
  const chatChoices = useMemo(() => chatAgentChoices(settings, looseNew), [settings, looseNew]);
  const windowWidth = useWindowWidth();
  const rowsBox = useRef<HTMLDivElement>(null);
  const plusBtn = useRef<HTMLButtonElement>(null);
  const [chatMenu, setChatMenu] = useState<{ at: AgentMenuAt; from: 'plus' | 'list' } | null>(null);
  // the blocks as drawn now: a drag reads them as it goes — «Без проекта» comes only once a project chat is in the air
  const blocksNow = useRef<readonly SessBlock[]>([]);
  const flipRef = useRef<SessionFlip | null>(null);
  const [looseDrop, setLooseDrop] = useState(false);
  // the time in a state goes by minutes; the models' first minute — by seconds is not worth a render each
  const now = useNow(30_000);
  // the pinned projects first, in the person's order (T-076), then the rest of «Открытые»
  const projects = useMemo(() => withPins(pinned, opened), [pinned, opened]);
  const list = useMemo(
    () =>
      sessionBlocks({
        order,
        all,
        tabs: dock.tabs,
        sessions: sessionsById(sessions),
        tasks: tasksById(tasks),
        mergeWaits,
        releases,
        merging,
        releaseMode: repo?.config?.release?.mode,
        away,
        projects,
        repo: repo ? { root: repo.root, name: repo.name } : null,
        isLive,
        looseDrop,
        sessionOrder,
      }),
    [order, all, dock.tabs, sessions, tasks, mergeWaits, releases, merging, away, projects, repo, looseDrop, sessionOrder],
  );
  // signature of real rows (ignores the temporary empty «Без проекта» group mounted during a chat drag)
  const orderSig = list.blocks
    .filter((b) => b.rows.length > 0)
    .map((b) => `${b.key}:${b.rows.map((r) => r.id).join(',')}`)
    .join('|');
  // useChatDrag's layout effect runs before useSessionFlip so drag transforms are stripped before FLIP measures final positions
  const drag = useChatDrag(rowsBox, blocksNow, orderSig, flipRef, setLooseDrop);
  flipRef.current = useSessionFlip(rowsBox);
  // rows can be reordered (and chats moved across groups) when the list is grouped by projects
  const byProject = order === 'project';
  const newChat = newChatHint(looseNew);
  const canPickAgent = !chatOpening && chatChoices.length > 0;
  useEffect(() => {
    if (!chatChoices.length && chatMenu) setChatMenu(null);
  }, [chatChoices.length, chatMenu]);
  useEffect(() => {
    setChatMenu(null);
  }, [repo?.root]);
  const width = clampSessListWidth(saved, windowWidth || saved);
  blocksNow.current = list.blocks;
  return (
    <nav className="sess-list" aria-label="Сессии" style={{ width }}>
      <WinterWorld sessions />
      <div className="sess-head">
        <span className="sess-title">Сессии</span>
        <span className="spacer" />
        <SessionsOrderButton order={order} />
        <button
          className={`btn icon sm ghost sess-all${all ? ' on' : ''}`}
          aria-pressed={all}
          aria-label="Все проекты"
          title={all ? 'Все проекты: показать только этот проект' : 'Все проекты: показать и живые сессии других проектов'}
          onClick={() => setSessionsAll(!all)}
        >
          <IcFolders />
        </button>
        {/* the chats: a new one and the past ones on one plate, as in the panel's bar (ui/design/dock-bar.md) */}
        <div className="dock-group">
          <button
            ref={plusBtn}
            className="btn icon ghost"
            disabled={chatOpening}
            title={chatChoices.length ? `${newChat.title}\nПравая кнопка — выбор агента` : newChat.title}
            aria-label={newChat.label}
            aria-haspopup={chatChoices.length ? 'menu' : undefined}
            aria-expanded={chatChoices.length ? chatMenu?.from === 'plus' : undefined}
            onClick={() => void exclusive(CHAT_BUSY, () => openChat())}
            onContextMenu={(e) => {
              const next = openAgentMenuFromEvent(e, canPickAgent);
              if (next) setChatMenu({ at: next, from: 'plus' });
            }}
          >
            <IcPlus />
          </button>
          <PastChats phone={false} />
        </div>
      </div>
      <div
        className="sess-rows"
        role="tablist"
        aria-orientation="vertical"
        ref={rowsBox}
        onContextMenu={(e) => {
          if (!isEmptySessionTarget(e.target) || drag.active()) return;
          const next = openAgentMenuFromEvent(e, canPickAgent);
          if (next) setChatMenu({ at: next, from: 'list' });
        }}
      >
        {list.blocks.map((b) => (
          <section key={b.key} className={`sess-group${b.home && !b.rows.length ? ' empty' : ''}`} aria-label={b.head ?? undefined} data-block={b.key}>
            {b.head !== null && (
              <div className="sess-proj" title={b.headTitle} data-flip={`head:${b.key}`}>
                <span className="sess-proj-name">{b.head}</span>
                {b.count !== undefined && <span className="n">{b.count}</span>}
              </div>
            )}
            {b.drop === null && !b.rows.length && <div className="sess-empty sess-drop-hint">Отпусти здесь — чат будет без проекта</div>}
            {b.rows.map((r, idx) => {
              const canMoveChat = byProject && movableRow(r);
              const canReorder = byProject && b.drop !== undefined && b.rows.length > 1;
              const canDrag = canMoveChat || canReorder;
              const hint = canMoveChat ? MOVE_HINT : canReorder ? REORDER_HINT : undefined;
              return (
                <Row
                  key={r.id}
                  r={r}
                  on={r.id === dock.active}
                  flash={r.id === flash}
                  named={list.named}
                  now={now}
                  voiceLive={r.id === liveVoiceSessionId ? { label: liveVoiceLabel, clock: liveVoiceClock } : null}
                  hint={hint}
                  grab={canDrag ? (e) => drag.down(e, r, b, idx, canMoveChat) : undefined}
                  step={canDrag ? (dir) => stepRow(r, b, idx, list.blocks, dir, canMoveChat) : undefined}
                  swallowed={drag.clicked}
                />
              );
            })}
            {drag.dropLine && drag.dropLine.block === b.key && <div className="sess-drop-line" style={{ top: drag.dropLine.top }} aria-hidden="true" />}
          </section>
        ))}
      </div>
      <WidthHandle width={width} />
      <AgentLaunchMenu
        at={chatMenu?.at ?? null}
        choices={chatChoices}
        disabled={chatOpening}
        trigger={chatMenu?.from === 'plus' ? plusBtn : rowsBox}
        heading={newChat.label}
        ariaLabel={newChat.label}
        itemLabel={(agent) => AGENT_LABEL[agent]}
        icon={<IcPlus />}
        portal
        onPick={(agent) => void exclusive(CHAT_BUSY, () => openChat(undefined, undefined, agent))}
        onClose={() => setChatMenu(null)}
      />
    </nav>
  );
}

/** What a chat row says of dragging and Alt+arrows (T-200, T-324): reorder within group or transfer across projects. */
const MOVE_HINT = 'Перетащи, чтобы поменять порядок или перенести в другой проект / «Без проекта» (Alt+↑ / Alt+↓)';
/** What a task session row says of dragging and Alt+arrows (T-324): reorder within its own project block. */
const REORDER_HINT = 'Перетащи, чтобы поменять порядок в проекте (Alt+↑ / Alt+↓)';

interface RowProps {
  r: SessRow;
  on: boolean;
  flash: boolean;
  named: boolean;
  now: number;
  /** Active dictation status for this session row (T-422). */
  voiceLive?: { label: string; clock: string } | null;
  /** drag/keyboard hint appended to the row tooltip */
  hint?: string;
  /** a row that may be reordered (or a chat dragged onto another project): pointer down handler */
  grab?: (e: ReactPointerEvent<HTMLElement>) => void;
  /** Alt+↑ / Alt+↓: reorder inside the group or (for chats at a boundary) move to the adjacent block */
  step?: (dir: -1 | 1) => void;
  /** true for the click that ends a drag: it opens nothing */
  swallowed?: () => boolean;
}

/**
 * A row: a tab of the open project (`role="tab"`, ×) or another project's session (a button: the board goes to its
 * project first, as a row of «Ждут тебя» — `goToSession`; no ×, it is stopped from its own project). `named` — no
 * project's head over the rows (by state, in one run) and other projects among them: the second line names the project.
 */
function Row({ r, on, flash, named, now, voiceLive, hint, grab, step, swallowed }: RowProps) {
  const s = r.session;
  const own = r.tab !== null;
  // a chat (no task) by the name Claude Code gave it, else by the time it began — as its tab
  const chat = s && !s.task ? chatTitle(s) : null;
  const waits = r.shown === 'waiting' || r.shown === 'needs_input';
  const state = !s
    ? ''
    : waits
      ? askText(s.last_ask) || SESSION_STATE_LABEL[s.state]
      : r.live
        ? shownLabel(s, r.hold)
        : s.state === 'crashed'
          ? SESSION_STATE_LABEL.crashed
          : SESSION_STATE_LABEL.ended;
  // a move waiting for Claude (T-205) says where the chat goes — not over Claude's question
  const said = r.move && !waits ? moveWaitText(r.move, agentWho(agentOf(s))) : state;
  const what = said && named ? `${r.project} · ${said}` : said;
  const since = s ? shownSince(s, r.shown, r.hold) : null;
  const age = since !== null ? ageText(now - since) : '';
  const who = chat ?? `${s?.task ?? r.id}${r.title ? ` «${r.title}»` : ''}`;
  const line = (
    <>
      <span className="sess-line">
        <IcState state={r.shown} title={agentGlyphTitle(s, r.shown, r.hold)} />
        {chat !== null ? (
          <>
            <span className="sess-name">{chat}</span>
          </>
        ) : (
          <>
            <span className="id">{s?.task ?? r.id.slice(0, 8)}</span>
            {r.analysis && (
              <span className="sess-kind" title={ANALYSIS_HINT}>
                А
              </span>
            )}
            {r.title && <span className="sess-name">{r.title}</span>}
          </>
        )}
        {age && <span className="sess-age">{age}</span>}
      </span>
      {voiceLive ? (
        <span className="sess-what live-hint">
          <i className="kid-dot" aria-hidden="true" />
          <span>{named ? `${r.project} · ${voiceLive.label}` : voiceLive.label}</span>
          {voiceLive.clock && <span className="kid-clock">{voiceLive.clock}</span>}
        </span>
      ) : (
        what && <span className={`sess-what${waits ? ' ask' : ''}`}>{what}</span>
      )}
    </>
  );
  const moveKeys = (e: ReactKeyboardEvent<HTMLElement>): boolean => {
    if (!step || !e.altKey || e.ctrlKey || e.metaKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return false;
    e.preventDefault();
    step(e.key === 'ArrowUp' ? -1 : 1);
    return true;
  };
  const extra = grab ? 'movable' : '';
  const activate = () => {
    if (swallowed?.()) return;
    if (!own) {
      void goToSession(r.id, true);
      return;
    }
    activateTab(r.id);
    // chosen by the person: the pty takes this board's size (another board may have it)
    terminals.claimFor(r.id);
  };
  const cls = ['sess-row', !own ? 'away' : '', own && on ? 'on' : '', own && !r.live ? 'dead' : '', own && flash ? 'flash' : '', extra].filter(Boolean).join(' ');
  const title = !own
    ? `${r.project} · ${who} — ${said}\nЩелчок — открыть проект ${r.project} и эту сессию${hint ? `\n${hint}` : ''}`
    : `${who}${said ? ` — ${said}` : ''}${r.tab !== null && r.tab < 9 ? ` · Ctrl+${r.tab + 1}` : ''}${hint ? `\n${hint}` : ''}`;
  // Same outer tag (`div`) for both own and away rows so switching projects keeps every DOM node mounted in place (T-369).
  return (
    <div
      className={cls}
      role="tab"
      aria-selected={own ? on : false}
      data-session={r.id}
      data-flip={r.id}
      tabIndex={0}
      onPointerDown={grab}
      onClick={activate}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || moveKeys(e) || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        activate();
      }}
      // Ctrl+1..9 go by the tabs, whatever the order of the list
      title={title}
    >
      {line}
      {own && (
        <button
          className="x"
          title={r.live ? (chat !== null ? 'Остановить чат и закрыть' : 'Остановить сессию и закрыть') : 'Закрыть'}
          aria-label={r.live ? 'Остановить и закрыть' : 'Закрыть'}
          onClick={(e) => {
            e.stopPropagation();
            void closeTabAsking(r.id);
          }}
        >
          <IcClose size={16} />
        </button>
      )}
    </div>
  );
}

// ---------- FLIP and unified drag-reorder / cross-project move (T-200, T-324) -----------------------------------

/** Bulk reveals (toggling «Все проекты» with dozens of rows, bulk reconnect) skip enter animations. */
const MAX_SESS_ENTERS = 24;

interface SessionFlip {
  /** captures current visual positions in scroll-content coordinates so the next commit animates smoothly from them */
  capture(): void;
  /** cancels running FLIP animations before pointer drag measures clean resting rects */
  cancelAll(): void;
}

/**
 * Scroll-safe FLIP for `.sess-rows` (T-324, T-369): rows and group headings (`[data-flip]`) glide on `translate`
 * (`--t-slow`) whenever their layout rest position changes, and newly added rows enter smoothly on `opacity` + `scale`
 * (`--t-base`). Active WAAPI `translate` is subtracted before comparing with the previous rest position so unrelated
 * renders mid-flight never read an animated coordinate or invert a running glide.
 */
function useSessionFlip(box: RefObject<HTMLDivElement | null>): SessionFlip {
  const last = useRef<Map<string, number> | null>(null);
  const seen = useRef<Map<string, number> | null>(null);
  const moving = useRef(new WeakMap<HTMLElement, Animation>());
  const entering = useRef(new WeakMap<HTMLElement, Animation>());

  const cancelMove = (el: HTMLElement) => {
    const a = moving.current.get(el);
    if (!a) return;
    moving.current.delete(el);
    a.cancel();
  };

  useLayoutEffect(() => {
    const root = box.current;
    if (!root || (!root.clientHeight && !root.clientWidth)) return;
    const rootRect = root.getBoundingClientRect();
    const base = rootRect.top - root.scrollTop;
    const prev = last.current;
    const captured = seen.current;
    seen.current = null;
    const dragging = root.classList.contains('dragging');
    const byKey = new Map<string, HTMLElement>();
    const items: FlipItemInput[] = [];
    for (const el of root.querySelectorAll<HTMLElement>('[data-flip]')) {
      const key = el.dataset.flip!;
      byKey.set(key, el);
      const dragged = (dragging && !captured) || (!!el.style.transform && !captured);
      if (dragged) {
        items.push({ key, visualTop: 0, translateY: 0, moving: false, visible: false, dragged: true });
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (!rect.width && !rect.height) continue;
      // centered scale from an active enter animation shifts rect.top by (offsetHeight - rect.height)/2 — subtract it
      const scaleOff = entering.current.has(el) ? (el.offsetHeight - rect.height) / 2 : 0;
      const run = moving.current.get(el);
      const translateY = run ? parseTranslate(getComputedStyle(el).translate).y : 0;
      const visible = rect.bottom > rootRect.top && rect.top < rootRect.bottom;
      items.push({ key, visualTop: rect.top - scaleOff - base, translateY, moving: !!run, visible, dragged: false });
    }
    const plan = planVerticalFlip(items, prev, captured);
    last.current = plan.rest;
    const slow = motionMs('--t-slow');
    const baseMs = motionMs('--t-base');
    if (!slow) {
      for (const el of byKey.values()) cancelMove(el);
      return;
    }
    const ease = motionEase();
    for (const key of plan.stops) {
      const el = byKey.get(key);
      if (el) cancelMove(el);
    }
    for (const { key, dy } of plan.moves) {
      const el = byKey.get(key);
      if (!el) continue;
      cancelMove(el);
      const anim = el.animate({ translate: [`0 ${dy}px`, '0 0'] }, { duration: slow, easing: ease });
      anim.id = 'sess-flip';
      moving.current.set(el, anim);
      const done = () => {
        if (moving.current.get(el) === anim) moving.current.delete(el);
      };
      anim.onfinish = done;
      anim.oncancel = done;
    }
    if (baseMs && plan.enters.length > 0 && plan.enters.length <= MAX_SESS_ENTERS) {
      for (const key of plan.enters) {
        const el = byKey.get(key);
        if (!el) continue;
        entering.current.get(el)?.cancel();
        const anim = el.animate({ opacity: [0, 1], scale: [0.98, 1] }, { duration: baseMs, easing: ease });
        anim.id = 'sess-enter';
        entering.current.set(el, anim);
        const done = () => {
          if (entering.current.get(el) === anim) entering.current.delete(el);
        };
        anim.onfinish = done;
        anim.oncancel = done;
      }
    }
  });
  return {
    capture() {
      const root = box.current;
      if (!root) return;
      const base = root.getBoundingClientRect().top - root.scrollTop;
      const m = new Map<string, number>();
      for (const el of root.querySelectorAll<HTMLElement>('[data-flip]')) m.set(el.dataset.flip!, el.getBoundingClientRect().top - base);
      seen.current = m;
    },
    cancelAll() {
      const root = box.current;
      if (!root) return;
      for (const el of root.querySelectorAll<HTMLElement>('[data-flip]')) cancelMove(el);
    },
  };
}

/** The block a chat dropped there goes to: its project's root, null — «Без проекта»; undefined — none (its own, no place). */
function dropOf(b: SessBlock | undefined, from: SessBlock): string | null | undefined {
  if (!b || b.key === from.key || b.drop === undefined) return undefined;
  return b.drop;
}

/** Moves the chat of `r` to `to` (a project's root, null — «Без проекта»), optionally at a target slot, once at a time. */
function sendMove(r: SessRow, to: string | null, opts?: { index?: number; order?: string[] }): void {
  void exclusive(moveBusy(r.id), () => moveChat(r.id, to, opts));
}

/**
 * Alt+↑ / Alt+↓ on a row in «по проектам» (T-200, T-324):
 * - inside the group: shifts the row one slot up/down and saves via `updateSessionOrder`;
 * - at the top/bottom boundary of a group (chats only): moves the chat to the adjacent block (bottom of previous / top of next),
 *   or below the last project into «Без проекта» when «Без проекта» is not drawn yet.
 */
function stepRow(r: SessRow, from: SessBlock, index: number, blocks: readonly SessBlock[], dir: -1 | 1, canMoveChat: boolean): void {
  const nextIndex = index + dir;
  if (from.drop !== undefined && nextIndex >= 0 && nextIndex < from.rows.length) {
    const ids = from.rows.map((x) => x.id);
    const next = moveItem(ids, index, nextIndex);
    if (next !== ids) void updateSessionOrder(from.drop, [...next]);
    return;
  }
  if (!canMoveChat) return;
  const places = blocks.filter((b) => b.key === from.key || b.drop !== undefined);
  const at = places.findIndex((b) => b.key === from.key);
  const next = places[at + dir];
  if (next) {
    const to = dropOf(next, from);
    if (to === undefined) return;
    const base = next.rows.map((x) => x.id).filter((id) => id !== r.id);
    const pos = dir === 1 ? 0 : base.length;
    const order = base.slice();
    order.splice(pos, 0, r.id);
    sendMove(r, to, { index: pos, order });
    return;
  }
  if (dir === 1 && from.drop !== null && !places.some((b) => b.drop === null)) {
    sendMove(r, null, { index: 0, order: [r.id] });
  }
}

interface DropLine {
  block: string;
  /** px relative to the target `.sess-group` */
  top: number;
}

interface ChatDrag {
  orderSig: string;
  row: SessRow;
  from: SessBlock;
  fromIndex: number;
  /** true for chats (may drop onto another project / «Без проекта»); false for task sessions (clamped to own block) */
  crossGroup: boolean;
  pointer: number;
  startX: number;
  startY: number;
  startScroll: number;
  lastX: number;
  lastY: number;
  el: HTMLElement;
  groupEl: HTMLElement;
  /** sibling row elements of `from` at lift time */
  rows: HTMLElement[];
  rects: RowRect[];
  gap: number;
  bounds: { min: number; max: number };
  /** current target slot inside `from` (`0 .. rows.length - 1`) */
  toIndex: number;
  /** whether the pointer is currently in an intra-group reorder gesture */
  inGroup: boolean;
  active: boolean;
  /** pending drop on another block (chats only): element, block key, destination drop target, and insertion slot */
  over: HTMLElement | null;
  overKey: string | null;
  overIndex: number;
  overTargetY: number | null;
  /** settling after release */
  settling: boolean;
}

/** Clears inline drag styles on all rows in `.sess-rows` at once (no snap-back transition). */
function resetRows(root: HTMLElement): void {
  root.classList.remove('dragging');
  for (const g of root.querySelectorAll<HTMLElement>('.sess-group.drop-on')) g.classList.remove('drop-on');
  for (const r of root.querySelectorAll<HTMLElement>('.sess-row')) {
    if (!r.style.transform && !r.classList.contains('lifted') && !r.classList.contains('settling') && !r.hasAttribute('data-drop-to')) continue;
    r.style.transition = 'none';
    r.style.transform = '';
    r.removeAttribute('data-drop-to');
    r.classList.remove('lifted', 'settling');
    void r.offsetHeight;
    r.style.transition = '';
  }
}

/**
 * Unified pointer drag for «Сессии» (T-200, T-205, T-324):
 * - intra-group reorder (chats and task sessions across «Без проекта», open project and away projects): neighbors part
 *   smoothly on `transform` (`--t-base`) using real variable row heights, lifted row settles into its slot without jump
 *   and commits via `updateSessionOrder`; task sessions stay rubber-clamped to their own block;
 * - cross-group move (chats only): highlights target `.sess-group.drop-on`, draws a crisp insertion bar at the exact
 *   target slot, mounts empty «Без проекта» when dragging a project chat, and calls `moveChat` with the target slot;
 * - auto-scrolls `.sess-rows` near its top/bottom edges; Esc, blur, pointercancel or external list updates cancel cleanly.
 */
function useChatDrag(
  box: RefObject<HTMLDivElement | null>,
  blocks: RefObject<readonly SessBlock[]>,
  orderSig: string,
  flipRef: RefObject<SessionFlip | null>,
  setLooseDrop: (show: boolean) => void,
) {
  const drag = useRef<ChatDrag | null>(null);
  const swallow = useRef(false);
  const cleanup = useRef<(() => void) | null>(null);
  const settleTimer = useRef<number | null>(null);
  const raf = useRef<number | null>(null);
  const [dropLine, setDropLine] = useState<DropLine | null>(null);

  const stopScroll = () => {
    if (raf.current !== null) {
      window.cancelAnimationFrame(raf.current);
      raf.current = null;
    }
  };

  // List changed underneath (either our own optimistic commit / server move landed, or another board changed the order):
  // cancel any in-flight drag/settle and strip inline transforms before paint so rows stand cleanly where seen.
  useLayoutEffect(() => {
    const root = box.current;
    if (!root) return;
    if (drag.current?.orderSig === orderSig) return;
    if (settleTimer.current !== null) {
      window.clearTimeout(settleTimer.current);
      settleTimer.current = null;
    }
    stopScroll();
    if (drag.current) {
      // capture current visual positions right before stripping drag styles when a cross-group move lands mid-settle
      if (drag.current.settling) flipRef.current?.capture();
      cleanup.current?.();
      drag.current = null;
      setLooseDrop(false);
      setDropLine(null);
    }
    resetRows(root);
  }, [orderSig, box, flipRef, setLooseDrop]);

  useEffect(
    () => () => {
      cleanup.current?.();
      stopScroll();
      if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
    },
    [],
  );

  const setNeighbors = (d: ChatDrag, to: number) => {
    d.rows.forEach((r, i) => {
      if (i === d.fromIndex) return;
      const shift = neighborShift(d.rects, d.gap, d.fromIndex, to, i);
      r.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  };

  const clearOver = (d: ChatDrag) => {
    if (d.over) {
      d.over.classList.remove('drop-on');
      d.over = null;
    }
    d.el.removeAttribute('data-drop-to');
    if (d.overKey !== null) {
      d.overKey = null;
      d.overIndex = 0;
      d.overTargetY = null;
      setDropLine(null);
    }
  };

  /** the block of the list as drawn now that takes the chat of `d` under `key`: its place, else undefined */
  const blockOf = (d: ChatDrag, key: string | undefined): SessBlock | undefined => {
    if (key === undefined) return undefined;
    const b = blocks.current.find((x) => x.key === key);
    return dropOf(b, d.from) !== undefined ? b : undefined;
  };

  const updateAt = (d: ChatDrag, clientX: number, clientY: number) => {
    const root = box.current;
    if (!root) return;
    d.lastX = clientX;
    d.lastY = clientY;
    const raw = clientY - d.startY + (root.scrollTop - d.startScroll);
    const dy = d.crossGroup ? raw : rubberClamp(raw, d.bounds.min, d.bounds.max);
    d.el.style.transform = `translateY(${dy}px)`;

    const rootRect = root.getBoundingClientRect();
    const base = rootRect.top - root.scrollTop;
    const dragTop = d.rects[d.fromIndex].top + dy;
    const dragMid = dragTop + d.rects[d.fromIndex].height / 2;

    if (d.crossGroup) {
      // the lifted row lets the pointer through (CSS): inspect the block underneath, bridging top padding and group seams
      const hit = document.elementFromPoint(clientX, clientY);
      let under = hit?.closest<HTMLElement>('.sess-group[data-block]') ?? null;
      if (!under && hit === root) {
        const groupEls = [...root.querySelectorAll<HTMLElement>(':scope > .sess-group[data-block]')];
        const groupRects = groupEls.map((g) => {
          const r = g.getBoundingClientRect();
          return { top: r.top, height: r.height };
        });
        const topPad = parseFloat(getComputedStyle(root).paddingTop) || 0;
        const gi = groupAtY(groupRects, clientY, topPad);
        if (gi >= 0) under = groupEls[gi];
      }
      const key = under && root.contains(under) ? under.dataset.block : undefined;
      const target = blockOf(d, key);
      if (target && under) {
        if (d.over !== under) {
          d.over?.classList.remove('drop-on');
          under.classList.add('drop-on');
          d.over = under;
        }
        // restore source group neighbors when dragging out to another group
        if (d.inGroup) {
          d.inGroup = false;
          d.toIndex = d.fromIndex;
          setNeighbors(d, d.fromIndex);
        }
        const targetEls = [...under.querySelectorAll<HTMLElement>(':scope > .sess-row')];
        const pointerContentY = clientY - base;
        if (targetEls.length) {
          d.el.removeAttribute('data-drop-to');
          const { rects: tRects, gap: tGap } = measureRows(targetEls, root);
          const slot = insertSlot(tRects, pointerContentY);
          const lineContentY = insertLineY(tRects, tGap, slot);
          const groupContentTop = under.getBoundingClientRect().top - base;
          d.overKey = target.key;
          d.overIndex = slot;
          d.overTargetY = lineContentY;
          if (lineContentY !== null) {
            const top = Math.round(lineContentY - groupContentTop);
            setDropLine((prev) => (prev && prev.block === target.key && prev.top === top ? prev : { block: target.key, top }));
          }
        } else {
          // empty target group (empty «Без проекта» drop hint or empty open project heading)
          const hintEl = under.querySelector<HTMLElement>('.sess-empty');
          if (!hintEl && target.head) d.el.setAttribute('data-drop-to', `в ${target.head}`);
          else d.el.removeAttribute('data-drop-to');
          d.overKey = target.key;
          d.overIndex = 0;
          d.overTargetY = hintEl ? hintEl.getBoundingClientRect().top - base : under.getBoundingClientRect().bottom - base + 2;
          setDropLine(null);
        }
        return;
      }
      clearOver(d);
      // far outside the list horizontally: act like T-200 «отпустил мимо» (no reorder commit)
      const nearList = clientX >= rootRect.left - 48 && clientX <= rootRect.right + 48;
      if (!nearList) {
        if (d.inGroup) {
          d.inGroup = false;
          d.toIndex = d.fromIndex;
          setNeighbors(d, d.fromIndex);
        }
        return;
      }
    }

    // intra-group reorder inside `from`
    d.inGroup = true;
    const to = slotInGroup(d.rects, d.fromIndex, dragMid);
    if (to !== d.toIndex) {
      d.toIndex = to;
      setNeighbors(d, to);
    }
  };

  const finish = (d: ChatDrag, commit: boolean) => {
    const root = box.current;
    stopScroll();
    cleanup.current?.();
    const targetBlock = commit && d.overKey !== null ? blockOf(d, d.overKey) : undefined;
    const movedGroup = targetBlock !== undefined && targetBlock.drop !== undefined;
    const movedSlot = commit && !movedGroup && d.inGroup && d.toIndex !== d.fromIndex && d.from.drop !== undefined;
    const dropIndex = d.overIndex;
    const dropTargetY = d.overTargetY;
    clearOver(d);
    d.settling = true;

    if (!movedSlot) setNeighbors(d, d.fromIndex);

    let settleY = 0;
    if (movedSlot) {
      settleY = targetDy(d.rects, d.gap, d.fromIndex, d.toIndex);
    } else if (movedGroup && dropTargetY !== null) {
      settleY = dropTargetY - d.rects[d.fromIndex].top;
    }

    d.el.classList.add('settling');
    d.el.style.transform = settleY ? `translateY(${settleY}px)` : '';

    if (movedGroup && targetBlock && targetBlock.drop !== undefined) {
      flipRef.current?.capture();
      const base = targetBlock.rows.map((x) => x.id).filter((id) => id !== d.row.id);
      const pos = Math.max(0, Math.min(base.length, dropIndex));
      const order = base.slice();
      order.splice(pos, 0, d.row.id);
      // send move immediately while row glides toward its target slot; if state arrives mid-settle, useLayoutEffect flips smoothly
      sendMove(d.row, targetBlock.drop, { index: pos, order });
    }

    const done = () => {
      if (drag.current !== d) return;
      settleTimer.current = null;
      drag.current = null;
      setLooseDrop(false);
      setDropLine(null);
      if (movedSlot && d.from.drop !== undefined) {
        flipRef.current?.capture();
        const ids = d.from.rows.map((x) => x.id);
        const next = moveItem(ids, d.fromIndex, d.toIndex);
        if (next !== ids) {
          void updateSessionOrder(d.from.drop, [...next]);
          return;
        }
      }
      if (root) resetRows(root);
    };

    const ms = motionMs('--t-base');
    if (ms) {
      if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
      settleTimer.current = window.setTimeout(done, ms);
    } else done();
  };

  const down = (e: ReactPointerEvent<HTMLElement>, row: SessRow, from: SessBlock, fromIndex: number, crossGroup: boolean) => {
    // the mouse only on PC: a finger scrolls the list (phone uses its own grip handle in PhoneSessions)
    if (e.button !== 0 || e.pointerType !== 'mouse' || drag.current) return;
    if ((e.target as HTMLElement).closest('.x')) return;
    const root = box.current;
    const groupEl = e.currentTarget.closest<HTMLElement>('.sess-group[data-block]');
    if (!root || !groupEl) return;
    const d: ChatDrag = {
      orderSig,
      row,
      from,
      fromIndex,
      crossGroup,
      pointer: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startScroll: root.scrollTop,
      lastX: e.clientX,
      lastY: e.clientY,
      el: e.currentTarget,
      groupEl,
      rows: [],
      rects: [],
      gap: 2,
      bounds: { min: 0, max: 0 },
      toIndex: fromIndex,
      inGroup: true,
      active: false,
      over: null,
      overKey: null,
      overIndex: 0,
      overTargetY: null,
      settling: false,
    };
    drag.current = d;

    const tickAutoScroll = () => {
      if (drag.current !== d || !d.active || d.settling) {
        raf.current = null;
        return;
      }
      const r = box.current;
      if (!r) {
        raf.current = null;
        return;
      }
      const rect = r.getBoundingClientRect();
      const delta = autoScrollDelta(d.lastY, rect.top, rect.bottom);
      if (!delta) {
        raf.current = null;
        return;
      }
      const before = r.scrollTop;
      r.scrollTop += delta;
      if (r.scrollTop !== before) {
        updateAt(d, d.lastX, d.lastY);
        raf.current = window.requestAnimationFrame(tickAutoScroll);
      } else {
        raf.current = null;
      }
    };

    const ensureAutoScroll = () => {
      const r = box.current;
      if (!r || raf.current !== null) return;
      const rect = r.getBoundingClientRect();
      if (autoScrollDelta(d.lastY, rect.top, rect.bottom) !== 0) {
        raf.current = window.requestAnimationFrame(tickAutoScroll);
      }
    };

    const lift = () => {
      flipRef.current?.cancelAll();
      d.rows = [...d.groupEl.querySelectorAll<HTMLElement>(':scope > .sess-row')];
      const measured = measureRows(d.rows, root);
      if (!measured.rects[d.fromIndex]) {
        drag.current = null;
        cleanup.current?.();
        return;
      }
      d.active = true;
      d.startScroll = root.scrollTop;
      d.rects = measured.rects;
      d.gap = measured.gap;
      d.bounds = groupDragBounds(d.rects, d.gap, d.fromIndex);
      d.el.classList.add('lifted');
      root.classList.add('dragging');
      document.body.classList.add('proj-drag');
      (document.activeElement as HTMLElement | null)?.blur?.();
      if (d.crossGroup && !d.row.loose && !blocks.current.some((b) => b.drop === null)) setLooseDrop(true);
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== d.pointer) return;
      const dy = ev.clientY - d.startY;
      const dx = ev.clientX - d.startX;
      if (!d.active) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
        lift();
      }
      ev.preventDefault();
      updateAt(d, ev.clientX, ev.clientY);
      ensureAutoScroll();
    };
    const onScroll = () => {
      if (drag.current === d && d.active && !d.settling) updateAt(d, d.lastX, d.lastY);
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== d.pointer) return;
      if (!d.active) {
        drag.current = null;
        cleanup.current?.();
        return;
      }
      // the click that follows this release must not show the session
      swallow.current = true;
      window.setTimeout(() => (swallow.current = false), 0);
      finish(d, ev.type === 'pointerup');
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      // one Esc — one layer: the drag, not the panel beside
      ev.preventDefault();
      ev.stopPropagation();
      if (d.active) finish(d, false);
      else {
        drag.current = null;
        cleanup.current?.();
      }
    };
    const onBlur = () => {
      if (d.active) finish(d, false);
      else {
        drag.current = null;
        cleanup.current?.();
      }
    };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onBlur);
    root.addEventListener('scroll', onScroll, { passive: true });
    cleanup.current = () => {
      cleanup.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onBlur);
      root.removeEventListener('scroll', onScroll);
      document.body.classList.remove('proj-drag');
    };
  };

  return { down, dropLine, active: () => !!drag.current?.active, clicked: () => swallow.current };
}

const orderTitle = (o: SessionsOrder): string => `Порядок списка: ${SESSIONS_ORDER_LABEL[o]}`;
const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * The order of the list (T-180): a 32 px button left of «все проекты»; its menu — by state, by projects, in one run, the
 * current one checked. A choice applies at once; this browser keeps it, another board window follows.
 */
function SessionsOrderButton({ order }: { order: SessionsOrder }) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<ReturnType<typeof dropdownMenuPlace> | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      return;
    }
    const measure = () => {
      const b = btn.current;
      const m = menu.current;
      if (!b || !m) return;
      const r = b.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) {
        setOpen(false);
        return;
      }
      const size = { width: m.offsetWidth, height: m.scrollHeight + m.offsetHeight - m.clientHeight };
      setPlace(dropdownMenuPlace({ width: window.innerWidth, height: window.innerHeight }, r, size));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (t && (wrap.current?.contains(t) || menu.current?.contains(t))) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // only the menu: the panel of the task beside the session stays — App skips an Esc while a `.menu` is open
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      btn.current?.focus();
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);
  const choose = (o: SessionsOrder) => {
    setOpen(false);
    btn.current?.focus(); // the item goes with the menu; the keyboard stays on the button
    setSessionsOrder(o);
  };
  const menuEl = open && (
    <div
      ref={menu}
      className={`menu sm order-menu sess-order-menu${place?.up ? ' up' : ''}`}
      role="menu"
      aria-label="Порядок списка"
      style={{
        left: place?.left ?? 0,
        top: place?.top ?? 0,
        ...(place?.maxH !== undefined ? { maxHeight: place.maxH, overflowY: 'auto' } : {}),
      }}
    >
      <div className="menu-label" aria-hidden="true">
        Порядок списка
      </div>
      {SESSIONS_ORDERS.map((o) => (
        <button key={o} className={`item${o === order ? ' current' : ''}`} role="menuitemradio" aria-checked={o === order} onClick={() => choose(o)}>
          <span className="main">
            <span>{capital(SESSIONS_ORDER_LABEL[o])}</span>
          </span>
          {o === order && <IcCheck size={16} className="check" />}
        </button>
      ))}
    </div>
  );
  return (
    <div className="menu-wrap sess-order" ref={wrap}>
      <button
        ref={btn}
        className={`btn icon sm ghost${open ? ' on' : ''}`}
        title={orderTitle(order)}
        aria-label={orderTitle(order)}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <IcGroups />
      </button>
      {menuEl && (typeof document !== 'undefined' ? createPortal(menuEl, document.body) : menuEl)}
    </div>
  );
}

/** The list's right edge (T-180): dragged — the list is as wide (`SESS_W_MIN`…`SESS_W_MAX`, and as the window allows). */
function WidthHandle({ width }: { width: number }) {
  const [active, setActive] = useState(false);
  const stopDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => stopDrag.current?.(), []);
  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault(); // no text selection while dragging
    stopDrag.current?.();
    const at = e.clientX;
    const from = width;
    setActive(true);
    const move = (ev: PointerEvent) => setSessListWidth(clampSessListWidth(from + (ev.clientX - at), window.innerWidth));
    const cleanup = () => {
      stopDrag.current = null;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    const up = () => {
      cleanup();
      setActive(false);
    };
    stopDrag.current = cleanup;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };
  return <div className={`sess-resizer${active ? ' active' : ''}`} onPointerDown={onDown} title="Потяни, чтобы изменить ширину" aria-hidden="true" />;
}

/** «Чат «Устройство сервера»» / «T-053 «…»» over the session in the middle of «Сессии»: whose chat or terminal it is. */
export function SessionTitle({ sessionId }: { sessionId: string }) {
  const s = useStore((st) => sessionsById(st.sessions).get(sessionId));
  const t = useStore((st) => (s?.task ? tasksById(st.tasks).get(s.task) : undefined));
  const mergeWait = useStore((st) => (s?.task ? st.mergeWaits.get(s.task) : undefined));
  const release = useStore((st) => (s?.task ? st.releases.get(s.task) : undefined));
  const mergeStarted = useStore((st) => (s?.task ? st.merging.get(s.task) : undefined));
  const releaseMode = useStore((st) => st.repo?.config?.release?.mode);
  if (!s) return null;
  const hold =
    t || mergeWait || release || mergeStarted !== undefined || releaseMode
      ? { task: t, mergeWait, release, ...(mergeStarted !== undefined ? { merging: true, mergeStarted } : {}), ...(releaseMode ? { releaseMode } : {}) }
      : undefined;
  const live = isLive(s);
  const st = live ? shownState(s, hold) : s.state === 'crashed' ? 'crashed' : 'ended';
  return (
    <span className="sess-now" title={`${s.task ? `${s.task}${t ? ` «${t.title}»` : ''}` : chatTitle(s)} · ${live ? shownLabel(s, hold) : SESSION_STATE_LABEL[s.state]}`}>
      <IcState state={st} title={agentGlyphTitle(s, st, hold)} />
      {s.task ? (
        <>
          <span className="id">{s.task}</span>
          {t && <span className="sess-name">{t.title}</span>}
        </>
      ) : (
        <>
          <span className="sess-name">{chatTitle(s)}</span>
        </>
      )}
    </span>
  );
}
