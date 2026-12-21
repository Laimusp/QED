import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { agentOf, isAgentKind, type AgentKind } from '@shared/api';
import { AGENT_LABEL, REVIEW_LABEL } from '@shared/labels';
import { agentWho, installedSessionAgents, linkAgentOf, taskAgent, taskLaunchAgent } from '../lib/agent';
import { closeWithoutSession, exclusive, finishTask, openSession, patchTask, retryLink, setKind, startReview, stopReview, undefer } from '../actions';
import { IcCheck, IcClock, IcClose, IcDrop, IcEdit, IcMergePending, IcPause, IcPlay, IcRetry, IcReview, IcStop, IcSwap, IcTerminal, IcTrash } from '../icons2';
import { type CardAction, DELETE_LABEL, cardActions } from '../lib/cardactions';
import { EDIT_LABEL, EDIT_SUB_LINKING, editSub } from '../lib/edit';
import { reviewAbout, usableHelpers } from '../lib/helpers';
import { anchorMenuPlace, pointMenuPlace } from '../lib/menu';
import { canMergeAgain } from '../lib/release';
import { SWIPE_SLOP } from '../lib/swipe';
import { askDelete, askDrop, type CardMenuAt, closeCardMenu, isLive, selectTask, sessionsByTask, setEditing, tasksById, useStore } from '../store';
import { kindOf, kindSwitch } from './Kind';
import { LATER_OFF_LABEL, LATER_OFF_SUB, laterAt } from '../lib/later';

/** An item: `sub` — the line under it, as in ⋮ of the panel and «…» of the card. */
interface Item {
  label: string;
  sub?: string;
  icon: React.ReactNode;
  run: () => void;
  danger?: boolean;
  disabled?: boolean;
}

/** The card the menu belongs to: the focus goes back to it, a scroll of what holds it closes the menu. */
const cardOf = (id: string): HTMLElement | null => document.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(id)}"]`);

/**
 * The menu of the right mouse button on a card of the queue or work (T-110, ui/design/card-menu.md): every action of the task at
 * the pointer — the panel's row and ⋮, the card's «…» (`lib/cardactions.ts`). A phone has no right button: «…» of the card
 * opens it there, under «…» (`anchor`, T-121). Keyed by the place it was opened at: a right click on another card (or
 * another point) is a new menu, measured anew.
 */
export function CardActions() {
  const at = useStore((s) => s.cardMenu);
  return at ? <CardActionsMenu key={`${at.task}\u0000${at.x}\u0000${at.y}`} at={at} /> : null;
}

function CardActionsMenu({ at }: { at: CardMenuAt }) {
  const task = useStore((s) => tasksById(s.tasks).get(at.task));
  const session = useStore((s) => sessionsByTask(s.sessions).get(at.task) ?? null);
  const settings = useStore((s) => s.settings);
  // who names tasks and finds their links (T-243): «Редактировать» says it
  const linker = useStore((s) => agentWho(linkAgentOf(s.settings)));
  const linking = useStore((s) => s.linking.has(at.task));
  const busy = useStore((s) => s.busy.has(at.task));
  const helpers = useStore((s) => s.helpers);
  const reviewState = useStore((s) => s.reviews.get(at.task)?.status);
  // ordered for after the work (T-203): the same item cancels the order
  const reviewQueued = reviewState === 'queued' && task?.status === 'doing';
  const reviewGoing = reviewState === 'running' || reviewQueued;
  const view = useStore((s) => s.view);
  const menu = useRef<HTMLDivElement>(null);
  const shield = useRef<HTMLDivElement>(null);
  /** where a finger or the mouse came down on the shield: a drag gives no click, it closes the menu on release */
  const shieldDown = useRef<{ x: number; y: number } | null>(null);
  const [place, setPlace] = useState<ReturnType<typeof pointMenuPlace> | null>(null);

  const usable = usableHelpers(helpers);
  const live = isLive(session);
  const history = !!task?.sessions.length;
  const defaultAgent = taskLaunchAgent(settings, task?.kind);
  const waitingForKind = linking && !task?.linked && !task?.kind_manual
    && taskLaunchAgent(settings, 'analysis') !== taskLaunchAgent(settings, 'task');
  const keys = task
    ? cardActions({
      status: task.status, linked: task.linked, linking, mergePending: canMergeAgain(task.merge),
      helpers: usable.length > 0, reviewGoing, deferred: laterAt(task) !== null,
      launchAgents: live ? [] : installedSessionAgents(settings), defaultAgent: waitingForKind ? undefined : defaultAgent, history,
    })
    : [];
  // the task closed or went, its status or kind changed, the models began or stopped looking, another view opened: what
  // the menu offers would change under the pointer — it closes before the paint, as ⋮ of the panel does
  const sig = task ? `${task.status}:${kindOf(task)}:${reviewState ?? ''}:${view}` : '';
  const first = useRef(sig);
  useLayoutEffect(() => {
    if (!keys.length || sig !== first.current) closeCardMenu();
  }, [keys.length, sig]);

  // measured as drawn (`offset*`: the opening animation moves the box, not its size), placed before the first paint
  useLayoutEffect(() => {
    const m = menu.current;
    if (!m) return;
    const win = { width: window.innerWidth, height: window.innerHeight };
    const size = { width: m.offsetWidth, height: m.scrollHeight + m.offsetHeight - m.clientHeight };
    setPlace(at.anchor ? anchorMenuPlace(win, at.anchor, size) : pointMenuPlace(win, at, size));
    // from the keys: the first item takes the focus, as in a menu of the system
    if (at.keys) m.querySelector<HTMLButtonElement>('.item:not(:disabled)')?.focus({ preventScroll: true });
  }, [at, keys.length]);

  useEffect(() => {
    const inside = (t: EventTarget | null) => t instanceof Node && !!menu.current?.contains(t);
    // a press anywhere else — a button of the mouse, a finger, a pen; the right button on another card opens its own menu
    const onDown = (e: PointerEvent) => {
      // the shield under a phone's menu closes it on its own click: closed (and gone) at the press, the tap's click
      // would land on what lies under it
      if (e.target instanceof Node && shield.current?.contains(e.target)) return;
      // «…» that opened it (a phone) closes it with its own tap: closed here, the tap's click would open it again
      if (at.anchor && e.target instanceof Element && e.target.closest('.more') && cardOf(at.task)?.contains(e.target)) return;
      if (!inside(e.target)) closeCardMenu();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // the focus was in the menu (opened from the keys): back to the card, not to the page
        if (inside(document.activeElement)) cardOf(at.task)?.focus({ preventScroll: true });
        closeCardMenu();
        return;
      }
      const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
      // the arrows walk the items from the card or the menu only: a chat field keeps its own
      if (!step || !(inside(document.activeElement) || document.activeElement === cardOf(at.task))) return;
      e.preventDefault();
      const items = [...(menu.current?.querySelectorAll<HTMLButtonElement>('.item:not(:disabled)') ?? [])];
      const i = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = i < 0 ? (step > 0 ? 0 : items.length - 1) : (i + step + items.length) % items.length;
      items[next]?.focus();
    };
    // the column (or the board) under the menu scrolls: the card leaves the pointer. A chat that scrolls to a new
    // message, the menu's own scroll — no
    const onScroll = (e: Event) => {
      const card = cardOf(at.task);
      if (e.target === document || (e.target instanceof Node && !inside(e.target) && !!card && e.target.contains(card))) closeCardMenu();
    };
    const close = () => closeCardMenu();
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, [at]);

  if (!task || !keys.length) return null;
  const id = task.id;
  const who = agentWho(taskAgent(session, defaultAgent));
  const launchHint = (agent: AgentKind): string | undefined => {
    if (history && session && agent !== agentOf(session)) return 'Новый разговор';
    if (!history && !waitingForKind && agent === defaultAgent) return 'По умолчанию';
    return undefined;
  };
  const kind = kindSwitch(kindOf(task));
  const items: Record<CardAction, Item> = {
    open: { label: live ? 'Показать сессию' : 'Открыть сессию', icon: <IcTerminal />, run: () => void exclusive(id, () => openSession(id)) },
    // T-213: into work without a session — Claude starts when «Открыть сессию» is chosen later
    start: { label: 'В работу', sub: 'Сессию не открывать', icon: <IcPlay />, run: () => void exclusive(id, () => patchTask(id, 'start')) },
    review: { label: REVIEW_LABEL, sub: reviewAbout(usable.map((h) => h.id), kindOf(task) === 'analysis'), icon: <IcReview />, run: () => void exclusive(id, () => startReview(id)) },
    'stop-review': reviewQueued
      ? { label: `Отменить ${REVIEW_LABEL.toLowerCase()}`, sub: 'после работы модели не запустятся', icon: <IcClose />, run: () => void exclusive(id, () => stopReview(id)) }
      : { label: `Остановить ${REVIEW_LABEL.toLowerCase()}`, sub: 'процессы моделей закроются', icon: <IcStop />, run: () => void exclusive(id, () => stopReview(id)) },
    done: {
      label: 'Готово',
      sub: live ? `${who} закроет задачу записью решения` : `откроется сессия, ${who} закроет задачу записью решения`,
      icon: <IcCheck />,
      run: () => void exclusive(id, () => finishTask(id)),
    },
    pause: { label: 'Пауза', sub: 'Вернуть в очередь', icon: <IcPause />, run: () => void exclusive(id, () => patchTask(id, 'pause')) },
    link: { label: 'Привязать', sub: 'Определить связи с другими задачами заново', icon: <IcRetry />, run: () => void retryLink(id) },
    // refused merges list their reasons in the panel (`doneErrors`), as «Закрыть без сессии» does: the panel opens
    merge: {
      label: 'Влить ветку',
      sub: 'Ещё раз влить ветку задачи в основную',
      icon: <IcMergePending />,
      run: () => {
        selectTask(id);
        void exclusive(id, () => patchTask(id, 'done'));
      },
    },
    // the edit window gives the focus back to the card when it closes (it was given to the card before it opened)
    edit: { label: EDIT_LABEL, sub: linking ? EDIT_SUB_LINKING : editSub(linker), icon: <IcEdit />, run: () => setEditing(id), disabled: linking },
    kind: { label: kind.label, sub: kind.sub, icon: <IcSwap />, run: () => void exclusive(id, () => setKind(id, kind.to)) },
    undefer: { label: LATER_OFF_LABEL, sub: LATER_OFF_SUB, icon: <IcClock />, run: () => void exclusive(id, () => undefer(id)) },
    close: { label: 'Закрыть без сессии', sub: 'если запись решения уже есть', icon: <IcCheck />, run: () => void exclusive(id, () => closeWithoutSession(id)) },
    // a cancel needs a reason (SPEC §«Карточка задачи»): the panel of the task opens with its reason row, as a drop on «Отменённые» does
    drop: { label: 'Отменить задачу', sub: 'причину спросит раздел задачи', icon: <IcDrop />, run: () => askDrop(id), danger: true },
    // a deletion cannot be undone: the panel of the task asks to confirm and says what goes with it (T-111)
    delete: { label: DELETE_LABEL, sub: 'насовсем — раздел задачи спросит подтверждение', icon: <IcTrash />, run: () => askDelete(id), danger: true },
  };

  return (
    <>
      {/* a phone's menu (opened by «…», T-122): a tap or a swipe anywhere else only closes it — the card under the finger
          does not open, the column does not scroll, the board does not turn (ui/design/card-menu.md, «телефон») */}
      {at.anchor && (
        <div
          ref={shield}
          className="menu-shield"
          aria-hidden="true"
          onPointerDown={(e) => {
            shieldDown.current = { x: e.clientX, y: e.clientY };
          }}
          onPointerUp={(e) => {
            const d = shieldDown.current;
            shieldDown.current = null;
            if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) >= SWIPE_SLOP) closeCardMenu();
          }}
          onPointerCancel={() => closeCardMenu()}
          onClick={() => closeCardMenu()}
          onContextMenu={(e) => {
            // a long press: the system's menu would open over the board
            e.preventDefault();
            closeCardMenu();
          }}
        />
      )}
      <div
        ref={menu}
        className={`menu sm ctx-menu${place?.up ? ' up' : ''}`}
        role="menu"
        aria-label={`Действия задачи ${id}`}
        // measured at the window's corner, not at the pointer: there, near the right edge, the box squeezed to its min width
        // and grew after the placing — past the edge, or over «…» that opened it
        style={{ left: place?.left ?? 0, top: place?.top ?? 0, ...(place?.maxH !== undefined ? { maxHeight: place.maxH, overflowY: 'auto' } : {}) }}
        onContextMenu={(e) => e.preventDefault()}
      >
        {keys.map((k, i) => {
          if (k === 'sep') return <div className="sep" key={`sep${i}`} />;
          const it: Item = isAgentKind(k) ? {
            label: `В работу с ${AGENT_LABEL[k]}`,
            sub: launchHint(k),
            icon: <IcPlay />,
            run: () => void exclusive(id, () => openSession(id, true, k)),
          } : items[k];
          return (
            <button
              key={k}
              className="item"
              role="menuitem"
              disabled={busy || it.disabled}
              onClick={() => {
                // the item goes with the menu: the focus goes back to the card, not to the page
                cardOf(id)?.focus({ preventScroll: true });
                closeCardMenu();
                it.run();
              }}
            >
              {it.icon}
              <span className="main">
                <span style={it.danger ? { color: 'var(--err)' } : undefined}>{it.label}</span>
                {it.sub && <span className="sub">{it.sub}</span>}
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}
