import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { type AwaySession, type SessionInfo } from '@shared/api';
import { LOOSE_HEAD, SESSION_STATE_LABEL, taskRef } from '@shared/labels';
import { CHAT_BUSY, closeSessionTab, exclusive, goToSession, openChat, updateSessionOrder } from '../actions';
import { IcArrowLeft, IcChevronDown, IcChevronUp, IcClose, IcFolders, IcGrip, IcPlus, IcState, IcStop } from '../icons2';
import { DRAG_THRESHOLD, autoScrollDelta, groupDragBounds, measureRows, neighborShift, rubberClamp, slotInGroup, targetDy, type RowRect } from '../lib/draglist';
import { motionMs } from '../lib/motion';
import { nextWaiting, pickGroups, rowEnd, rowWho, sessionDots, sessionsText, stopNote, stopQuestion, waitingBesides, waitingText, type RowEnd } from '../lib/phonesessions';
import { moveItem, withPins } from '../lib/projects';
import { shownLabel, shownState, taskHoldOf, type TaskHold } from '../lib/sessionstate';
import { askText, chatTitle, waitingCount } from '../lib/text';
import { holdsOf, isLive, openTabTask, sessionsById, setDockOpen, setPickerOpen, setSessionsAll, tasksById, useStore } from '../store';
import { glyphTitle } from '../lib/agent';
import { ANALYSIS_HINT } from './Kind';
import { PastChats } from './PastChats';
import { PhoneNewChatButton } from './PhoneNewChatButton';
import { useLiveChatVoice } from './chat/Voice';
import { clock as voiceClock } from '../voice/audio';

/**
 * The glyph's state of a tab's session: a live one's own (asleep at the limit — the limit), an ended one's end.
 */
function stateOf(s: SessionInfo | undefined, hold?: TaskHold) {
  if (!s) return null;
  return isLive(s) ? shownState(s, hold) : s.state === 'crashed' ? 'crashed' : 'ended';
}

/** What a row says under its name: Claude's question while it waits for the person, else the state. */
function whatOf(s: SessionInfo, hold?: TaskHold): { text: string; ask: boolean } {
  const shown = stateOf(s, hold);
  if (shown === 'waiting' || shown === 'needs_input') return { text: askText(s.last_ask) || SESSION_STATE_LABEL[s.state], ask: true };
  if (isLive(s)) return { text: shownLabel(s, hold), ask: false };
  return { text: s.state === 'crashed' ? SESSION_STATE_LABEL.crashed : SESSION_STATE_LABEL.ended, ask: false };
}

/** The busy mark of a session being stopped from the list: its «×» does not ask twice while the server stops it. */
const stopBusy = (sessionId: string): string => `stop:${sessionId}`;

/** A session chosen in the strip or the list: it comes on screen at once — another project's after the board went there. */
function go(sessionId: string): void {
  setPickerOpen(false);
  void goToSession(sessionId, false);
}

/**
 * Over the phone's open session (T-135, ui/design/phone-sessions.md), one strip of 48: «←» to the board, the task's
 * number (its card at once), the title with ▾ and under it the dots of the open session's section — the open project's
 * sessions or «Без проекта» (T-286; the list of sessions drops from here), the yellow number of the sessions that wait
 * for the person (to the one that waits), «Чат | Терминал».
 */
export function PhoneSessionBar({ sessionId, viewSwitch }: { sessionId: string | null; viewSwitch: ReactNode }) {
  const dock = useStore((s) => s.dock);
  const sessions = useStore((s) => s.sessions);
  const away = useStore((s) => s.away);
  const tasks = useStore((s) => s.tasks);
  const mergeWaits = useStore((s) => s.mergeWaits);
  const releases = useStore((s) => s.releases);
  const merging = useStore((s) => s.merging);
  const releaseMode = useStore((s) => s.repo?.config?.release?.mode);
  const open = useStore((s) => s.pickerOpen);
  const byId = useMemo(() => sessionsById(sessions), [sessions]);
  const tById = tasksById(tasks);
  const holds = useMemo(() => ({ tasks: tById, mergeWaits, releases, merging, releaseMode }), [tById, mergeWaits, releases, merging, releaseMode]);
  const s = sessionId ? byId.get(sessionId) : undefined;
  const t = s?.task ? tById.get(s.task) : undefined;
  const dots = sessionDots(dock.tabs, byId, sessionId, holds);
  // a session that waits only for automatic merge queue or active release is not one that waits for you (T-365)
  const waiting = waitingBesides(sessions, away, sessionId, holds);
  const sHold = s ? taskHoldOf(s, holds) : undefined;
  const sState = stateOf(s, sHold);
  // a chat by the name Claude Code gave it, else «Чат 21:40»; a task by its title (a card gone — its number)
  const name = !s ? '' : s.task ? (t?.title ?? s.task) : s.chat_title || chatTitle(s);
  return (
    <>
      <button
        className="btn icon ghost dock-back"
        onClick={() => {
          setPickerOpen(false);
          setDockOpen(false);
        }}
        title="Назад к доске"
        aria-label="Назад к доске"
      >
        <IcArrowLeft />
      </button>
      {/* the card in one tap, the same commit that folds the session: the panel stands under it without its entrance —
          no frame of the board between (`panelInstant`) */}
      {s?.task && t && (
        <button
          className="ps-num"
          onClick={() => {
            setPickerOpen(false);
            if (openTabTask(s.session_id, true)) setDockOpen(false);
          }}
          aria-label={`Карточка задачи ${taskRef(s.task, t.title)}`}
          title="Карточка задачи"
        >
          {s.task}
        </button>
      )}
      <button
        className={`ps-title${open ? ' on' : ''}`}
        onClick={() => setPickerOpen(!open)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`${name || 'Сессия'}: все сессии`}
        title="Все сессии"
      >
        <span className="ps-line">
          <IcState state={sState} title={glyphTitle(s, sState, sHold)} />
          <span className="ps-name">{name}</span>
          {open ? <IcChevronUp size={16} /> : <IcChevronDown size={16} />}
        </span>
        {dots.length > 1 && (
          <span className="ps-dots" aria-hidden="true">
            {dots.map((d) => (
              <i key={d.session} className={`${d.tone}${d.on ? ' on' : ''}`} />
            ))}
          </span>
        )}
      </button>
      {waiting > 0 && (
        <button
          className="ps-wait"
          onClick={() => {
            const id = nextWaiting(sessions, away, sessionId, holds);
            if (id) go(id);
          }}
          aria-label={`К сессии, что ждёт тебя (${waitingText(waiting)})`}
          title="К сессии, что ждёт тебя"
        >
          <IcState state="waiting" title="" />
          {waiting}
        </button>
      )}
      {viewSwitch}
    </>
  );
}

/**
 * Under the phone's board (T-135): the summary «5 сессий · 2 ждут» — a tap lifts the list of sessions — and «+ Чат».
 * The number of the waiting is every project's, as on «Сессии» of the header.
 */
export function PhoneSummaryBar() {
  const tabs = useStore((s) => s.dock.tabs.length);
  const waiting = useStore((s) => waitingCount(s.sessions, s.away, holdsOf(s)));
  const open = useStore((s) => s.pickerOpen);
  const chatOpening = useStore((s) => s.busy.has(CHAT_BUSY));
  return (
    <>
      <button className={`ps-sum${open ? ' on' : ''}`} onClick={() => setPickerOpen(!open)} aria-expanded={open} aria-haspopup="dialog" title="Все сессии">
        <span className="ps-sum-n">{sessionsText(tabs)}</span>
        {waiting > 0 && (
          <span className="ps-sum-w">
            <span className="dot8 warn" />
            {waitingText(waiting)}
          </span>
        )}
        {open ? <IcChevronDown size={16} /> : <IcChevronUp size={16} />}
      </button>
      {/* with its word: a bare «+» right under «+ Новая задача» would read as one more way to a task */}
      <PhoneNewChatButton className="btn dock-chat" chatOpening={chatOpening} dismissKey={open} onLaunch={(agent) => void exclusive(CHAT_BUSY, () => openChat(undefined, undefined, agent))}>
        <IcPlus size={16} /> Чат
      </PhoneNewChatButton>
    </>
  );
}

/**
 * The phone's list of sessions (T-135, ui/design/phone-sessions.md): drops from the strip over a session (`top`), rises
 * from the summary under the board. A row per session — its glyph, number and title, under it Claude's question or the
 * state; a tap shows it at once. «Все проекты» — every project's live sessions by groups, as «Сессии» of the PC (T-112);
 * off — the other projects' waiting ones still show, under their own heading. «Прошлые чаты» and «+ Чат» at the foot.
 * It closes by its ×, a tap past it, Esc, Back (that one closes only the list — boot.ts) and whenever another session
 * comes on screen or the session folds.
 * Every session of the open project has a «×» of its own (T-149 for chats, T-197 for tasks' too — as the tabs of the PC):
 * live — the row turns into a question with «Остановить», and only that stops Claude and closes the tab; ended — the
 * tab closes at once.
 */
export function SessionPicker({ top }: { top: boolean }) {
  const dock = useStore((s) => s.dock);
  const sessions = useStore((s) => s.sessions);
  const tasks = useStore((s) => s.tasks);
  const mergeWaits = useStore((s) => s.mergeWaits);
  const releases = useStore((s) => s.releases);
  const merging = useStore((s) => s.merging);
  const away = useStore((s) => s.away);
  const all = useStore((s) => s.sessionsAll);
  const repo = useStore((s) => s.repo);
  const opened = useStore((s) => s.projectOrder);
  const pinned = useStore((s) => s.projects.pinned);
  const sessionOrder = useStore((s) => s.sessionOrder);
  const chatOpening = useStore((s) => s.busy.has(CHAT_BUSY));
  const busy = useStore((s) => s.busy);
  const liveVoice = useLiveChatVoice();
  const liveVoiceSessionId = liveVoice.phase !== 'idle' ? (liveVoice.source?.sessionId ?? null) : null;
  const liveVoiceInfo =
    liveVoiceSessionId !== null
      ? {
          label:
            liveVoice.phase === 'recording'
              ? 'Идёт запись'
              : liveVoice.showStartingLabel
                ? 'Включаю микрофон…'
                : 'Микрофон',
          clock: liveVoice.phase === 'recording' ? voiceClock(liveVoice.secs) : '',
        }
      : null;
  /** the session whose row asks «Остановить …?» — one at a time */
  const [asking, setAsking] = useState<string | null>(null);
  const askingRef = useRef(asking);
  askingRef.current = asking;
  const rowsBox = useRef<HTMLDivElement>(null);
  const order = useMemo(() => withPins(pinned, opened), [pinned, opened]);
  const groups = useMemo(() => pickGroups(all, order, away, repo?.root ?? null, repo?.name ?? null, sessionOrder), [all, order, away, repo, sessionOrder]);
  const byId = sessionsById(sessions);
  const tById = tasksById(tasks);
  const holds = useMemo(
    () => ({ tasks: tById, mergeWaits, releases, merging, releaseMode: repo?.config?.release?.mode }),
    [tById, mergeWaits, releases, merging, repo?.config?.release?.mode],
  );

  // another session on screen, the session folded or opened (a row, «+ Чат», a past chat, a notice): the list has done its job
  const shown = useRef({ active: dock.active, open: dock.open });
  useEffect(() => {
    if (shown.current.active !== dock.active || shown.current.open !== dock.open) setPickerOpen(false);
  }, [dock.active, dock.open]);
  useEffect(() => {
    // Esc takes back the question first, the list after it
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (askingRef.current) setAsking(null);
      else setPickerOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  /** «Остановить» of the question (or «×» of an ended session): the pty stops if it still runs, the tab closes */
  const stopRow = (id: string) => {
    setAsking(null);
    void exclusive(stopBusy(id), () => closeSessionTab(id, isLive(byId.get(id))));
  };

  // the chats without a project (T-200) under their own heading at the end, as «Без проекта» of the PC
  const looseTabs = dock.tabs.filter((id) => byId.get(id)?.loose === true);
  const projectTabs = dock.tabs.filter((id) => byId.get(id)?.loose !== true);
  const orderSig = [
    `here:${projectTabs.join(',')}`,
    ...groups
      .filter((g): g is Extract<typeof g, { kind: 'away' }> => g.kind === 'away')
      .map((g) => `away:${g.group.root}:${g.group.sessions.map((a) => a.session_id).join(',')}`),
    `loose:${looseTabs.join(',')}`,
  ].join('|');
  const drag = usePhoneDrag(rowsBox, orderSig);

  const pickRow = (id: string, groupTarget: string | null | undefined, ids: readonly string[], index: number) => {
    const s = byId.get(id);
    if (!s) return null;
    const t = s.task ? tById.get(s.task) : undefined;
    const kind = rowEnd(isLive(s), true);
    const canGrab = groupTarget !== undefined && ids.length > 1;
    return (
      <PickRow
        key={id}
        s={s}
        title={s.task ? (t?.title ?? '') : null}
        analysis={t?.kind === 'analysis'}
        hold={taskHoldOf(s, holds)}
        on={id === dock.active}
        voiceLive={id === liveVoiceSessionId ? liveVoiceInfo : null}
        end={busy.has(stopBusy(id)) ? null : kind}
        asking={asking === id && kind === 'stop'}
        onX={() => (kind === 'stop' ? setAsking(id) : stopRow(id))}
        onStop={() => stopRow(id)}
        onKeep={() => setAsking(null)}
        onGrab={canGrab ? (e) => drag.down(e, groupTarget, ids, index) : undefined}
        swallowed={drag.clicked}
      />
    );
  };

  return createPortal(
    <>
      <div className={`ps-scrim${top ? ' top' : ''}`} onClick={() => setPickerOpen(false)} />
      <div className={`ps-sheet${top ? ' top' : ''}`} role="dialog" aria-label="Сессии">
        <div className="ps-head">
          <span className="ps-h">Сессии</span>
          <span className="ps-cnt">{dock.tabs.length}</span>
          <span className="spacer" />
          <button
            className={`btn ps-all${all ? ' on' : ''}`}
            aria-pressed={all}
            onClick={() => setSessionsAll(!all)}
            title={all ? 'Показать только этот проект' : 'Показать и сессии других проектов'}
          >
            <IcFolders size={16} /> Все проекты
          </button>
          <button className="btn icon ghost lg ps-x" onClick={() => setPickerOpen(false)} aria-label="Закрыть" title="Закрыть">
            <IcClose />
          </button>
        </div>
        <div className="ps-rows" ref={rowsBox}>
          {groups.map((g) => {
            if (g.kind === 'here' && !projectTabs.length) return null;
            if (g.kind === 'here')
              return (
                <section key="here" className="ps-group" aria-label={g.name ? `Проект ${g.name}` : undefined}>
                  {g.name && (
                    <div className="ps-proj" title={repo?.root}>
                      <IcFolders size={16} /> {g.name}
                    </div>
                  )}
                  {projectTabs.map((id, idx) => pickRow(id, repo?.root, projectTabs, idx))}
                </section>
              );
            const rows = g.kind === 'away' ? g.group.sessions : g.sessions;
            const head = g.kind === 'away' ? g.group.name : 'Ждут тебя в других проектах';
            const awayIds = g.kind === 'away' ? rows.map((a) => a.session_id) : null;
            const awayRoot = g.kind === 'away' ? g.group.root : undefined;
            return (
              <section key={g.kind === 'away' ? g.group.root : 'waiting'} className="ps-group" aria-label={head}>
                <div className="ps-proj" title={g.kind === 'away' ? g.group.root : undefined}>
                  <IcFolders size={16} /> {head}
                </div>
                {rows.map((a, idx) => (
                  <PickRow
                    key={a.session_id}
                    s={a}
                    title={a.task ? a.title : null}
                    analysis={a.kind === 'analysis'}
                    hold={taskHoldOf(a)}
                    on={false}
                    project={g.kind === 'waiting' ? a.repo_name : undefined}
                    voiceLive={a.session_id === liveVoiceSessionId ? liveVoiceInfo : null}
                    onGrab={awayRoot !== undefined && awayIds && awayIds.length > 1 ? (e) => drag.down(e, awayRoot, awayIds, idx) : undefined}
                    swallowed={drag.clicked}
                  />
                ))}
              </section>
            );
          })}
          {looseTabs.length > 0 && (
            <section className="ps-group" aria-label={LOOSE_HEAD}>
              <div className="ps-proj">
                <IcFolders size={16} /> {LOOSE_HEAD}
              </div>
              {looseTabs.map((id, idx) => pickRow(id, null, looseTabs, idx))}
            </section>
          )}
        </div>
        <div className="ps-foot">
          <PastChats phone words />
          <PhoneNewChatButton className="btn ps-foot-btn" chatOpening={chatOpening} onLaunch={(agent) => void exclusive(CHAT_BUSY, () => openChat(undefined, undefined, agent))}>
            <IcPlus size={16} /> Чат
          </PhoneNewChatButton>
        </div>
      </div>
    </>,
    document.body,
  );
}

interface RowEndProps {
  /** what its «×» does (T-149, T-197); none — no «×» */
  end?: RowEnd;
  /** the row asks «Остановить …?» instead of showing the session */
  asking?: boolean;
  onX?: () => void;
  onStop?: () => void;
  onKeep?: () => void;
  /** finger/mouse drag handle inside reorderable groups (T-324) */
  onGrab?: (e: ReactPointerEvent<HTMLElement>) => void;
  /** true right after a drag ends: suppresses accidental tap */
  swallowed?: () => boolean;
  /** Active dictation status for this session row (T-422). */
  voiceLive?: { label: string; clock: string } | null;
}

/**
 * A row of the list: the glyph, the task's number and title (a chat — «Чат «…»» or «Чат 21:40»), under it Claude's
 * question (yellow mark) or the state; another project's waiting one — its project after it.
 * A session of the open project — «×» at the right (T-149, T-197); asked — the row is the question: «Остановить» `danger solid`
 * across its bottom, «Не останавливать» at the right. «Остановить» always ends left of where the «×» was (the list may
 * scroll the question into view, never sideways): a second quick tap on the «×» lands on the words or on «Не
 * останавливать», never on «Остановить».
 */
function PickRow({
  s,
  title,
  analysis,
  hold,
  on,
  project,
  end,
  asking,
  onX,
  onStop,
  onKeep,
  onGrab,
  swallowed,
  voiceLive,
}: { s: SessionInfo | AwaySession; title: string | null; analysis?: boolean; hold?: TaskHold; on: boolean; project?: string } & RowEndProps) {
  const what = whatOf(s, hold);
  const st = stateOf(s, hold);
  const name = title === null ? chatTitle(s) : title;
  // the question in view once, when it opens: the list re-renders with every change of the sessions, the person may scroll
  const askRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (asking) askRef.current?.scrollIntoView({ block: 'nearest' });
  }, [asking]);
  if (asking)
    return (
      <div
        className={`ps-ask${on ? ' on' : ''}`}
        role="group"
        aria-label={stopQuestion(s, name)}
        data-session={s.session_id}
        ref={askRef}
      >
        <span className="ps-ask-q">{stopQuestion(s, name)}</span>
        <span className="ps-ask-sub">{stopNote(s)}</span>
        <span className="ps-ask-btns">
          <button className="btn danger solid ps-ask-yes" onClick={onStop}>
            <IcStop size={16} /> Остановить
          </button>
          <button className="btn icon ghost lg ps-ask-no" onClick={onKeep} title="Не останавливать" aria-label="Не останавливать">
            <IcClose />
          </button>
        </span>
      </div>
    );
  const row = (
    <button
      className={`ps-row${on ? ' on' : ''}${isLive(s) ? '' : ' dead'}${end ? ' with-x' : ''}${onGrab ? ' with-grip' : ''}`}
      data-session={s.session_id}
      aria-current={on || undefined}
      onClick={() => {
        if (!swallowed?.()) go(s.session_id);
      }}
    >
      <span className="ps-g">
        <IcState state={st} title={glyphTitle(s, st, hold)} />
      </span>
      <span className="ps-l1">
        {s.task && <span className="ps-id">{s.task}</span>}
        {analysis && (
          <span className="sess-kind" title={ANALYSIS_HINT}>
            А
          </span>
        )}
        {name}
      </span>
      {voiceLive ? (
        <span className="ps-l2 live-hint">
          <i className="kid-dot" aria-hidden="true" />
          <span>{voiceLive.label}</span>
          {voiceLive.clock && <span className="kid-clock">{voiceLive.clock}</span>}
          {project && <span className="ps-pj"> · {project}</span>}
        </span>
      ) : (
        <span className={`ps-l2${what.ask ? ' ask' : ''}`}>
          {what.text}
          {project && <span className="ps-pj"> · {project}</span>}
        </span>
      )}
    </button>
  );
  if (!end && !onGrab) return row;
  return (
    <div className="ps-item" data-ps-row={s.session_id}>
      {onGrab && (
        <span className="ps-grip" role="presentation" aria-hidden="true" onPointerDown={onGrab}>
          <IcGrip size={16} />
        </span>
      )}
      {row}
      {end && (
        <button
          className="btn icon ghost lg ps-end"
          onClick={onX}
          aria-label={`${end === 'stop' ? 'Остановить' : 'Закрыть'} ${rowWho(s, name)}`}
          title={`${end === 'stop' ? 'Остановить' : 'Закрыть'} ${s.task ? 'сессию' : 'чат'}${end === 'stop' ? ' — спрошу подтверждение' : ''}`}
        >
          <IcClose size={16} />
        </button>
      )}
    </div>
  );
}

// ---------- finger/pointer reorder inside phone SessionPicker groups (T-324) --------------------------------------

interface PhoneDrag {
  orderSig: string;
  group: string | null;
  ids: readonly string[];
  fromIndex: number;
  toIndex: number;
  pointer: number;
  startY: number;
  startScroll: number;
  lastY: number;
  groupEl: HTMLElement;
  itemEl: HTMLElement;
  items: HTMLElement[];
  rects: RowRect[];
  gap: number;
  bounds: { min: number; max: number };
  active: boolean;
  settling: boolean;
}

function resetPhoneGroup(root: HTMLElement): void {
  for (const g of root.querySelectorAll<HTMLElement>('.ps-group.dragging')) g.classList.remove('dragging');
  for (const el of root.querySelectorAll<HTMLElement>('.ps-item, .ps-ask')) {
    if (!el.style.transform && !el.classList.contains('lifted') && !el.classList.contains('settling')) continue;
    el.style.transition = 'none';
    el.style.transform = '';
    el.classList.remove('lifted', 'settling');
    void el.offsetHeight;
    el.style.transition = '';
  }
}

/**
 * Reordering rows by their `IcGrip` handle inside a `.ps-group` on phone (T-324):
 * handle has `touch-action: none` so the rest of each row scrolls `.ps-rows` and taps normally;
 * siblings part smoothly on `transform` (`--t-base`) using real row heights, clamped with soft rubber resistance,
 * auto-scrolls `.ps-rows` near its edges, settles into its slot, and commits via `updateSessionOrder`.
 */
function usePhoneDrag(box: RefObject<HTMLDivElement | null>, orderSig: string) {
  const drag = useRef<PhoneDrag | null>(null);
  const swallow = useRef(false);
  const cleanup = useRef<(() => void) | null>(null);
  const settleTimer = useRef<number | null>(null);
  const raf = useRef<number | null>(null);

  const stopScroll = () => {
    if (raf.current !== null) {
      window.cancelAnimationFrame(raf.current);
      raf.current = null;
    }
  };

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
      cleanup.current?.();
      drag.current = null;
    }
    resetPhoneGroup(root);
  }, [orderSig, box]);

  useEffect(
    () => () => {
      cleanup.current?.();
      stopScroll();
      if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
    },
    [],
  );

  const setNeighbors = (d: PhoneDrag, to: number) => {
    d.items.forEach((el, i) => {
      if (i === d.fromIndex) return;
      const shift = neighborShift(d.rects, d.gap, d.fromIndex, to, i);
      el.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  };

  const updateY = (d: PhoneDrag, clientY: number) => {
    const root = box.current;
    if (!root) return;
    d.lastY = clientY;
    const raw = clientY - d.startY + (root.scrollTop - d.startScroll);
    const dy = rubberClamp(raw, d.bounds.min, d.bounds.max);
    d.itemEl.style.transform = `translateY(${dy}px)`;
    const dragMid = d.rects[d.fromIndex].top + dy + d.rects[d.fromIndex].height / 2;
    const to = slotInGroup(d.rects, d.fromIndex, dragMid);
    if (to !== d.toIndex) {
      d.toIndex = to;
      setNeighbors(d, to);
    }
  };

  const finish = (d: PhoneDrag, commit: boolean) => {
    const root = box.current;
    stopScroll();
    cleanup.current?.();
    const moved = commit && d.toIndex !== d.fromIndex;
    d.settling = true;
    const target = moved ? targetDy(d.rects, d.gap, d.fromIndex, d.toIndex) : 0;
    if (!moved) setNeighbors(d, d.fromIndex);
    d.itemEl.classList.add('settling');
    d.itemEl.style.transform = target ? `translateY(${target}px)` : '';
    const done = () => {
      if (drag.current !== d) return;
      settleTimer.current = null;
      drag.current = null;
      if (moved) {
        const next = moveItem(d.ids, d.fromIndex, d.toIndex);
        if (next !== d.ids) {
          void updateSessionOrder(d.group, [...next]);
          return;
        }
      }
      if (root) resetPhoneGroup(root);
    };
    const ms = motionMs('--t-base');
    if (ms) {
      if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
      settleTimer.current = window.setTimeout(done, ms);
    } else done();
  };

  const down = (e: ReactPointerEvent<HTMLElement>, group: string | null, ids: readonly string[], fromIndex: number) => {
    if ((e.pointerType === 'mouse' && e.button !== 0) || drag.current) return;
    const root = box.current;
    const itemEl = e.currentTarget.closest<HTMLElement>('.ps-item');
    const groupEl = itemEl?.closest<HTMLElement>('.ps-group');
    if (!root || !itemEl || !groupEl) return;
    e.stopPropagation();
    const d: PhoneDrag = {
      orderSig,
      group,
      ids,
      fromIndex,
      toIndex: fromIndex,
      pointer: e.pointerId,
      startY: e.clientY,
      startScroll: root.scrollTop,
      lastY: e.clientY,
      groupEl,
      itemEl,
      items: [],
      rects: [],
      gap: 2,
      bounds: { min: 0, max: 0 },
      active: false,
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
        updateY(d, d.lastY);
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
      const items = [...d.groupEl.querySelectorAll<HTMLElement>(':scope > .ps-item, :scope > .ps-ask')];
      const measured = measureRows(items, root);
      const actualIndex = items.indexOf(d.itemEl);
      if (actualIndex < 0 || !measured.rects[actualIndex]) {
        drag.current = null;
        cleanup.current?.();
        return;
      }
      d.active = true;
      d.fromIndex = actualIndex;
      d.toIndex = actualIndex;
      d.startScroll = root.scrollTop;
      d.items = items;
      d.rects = measured.rects;
      d.gap = measured.gap;
      d.bounds = groupDragBounds(d.rects, d.gap, actualIndex);
      d.groupEl.classList.add('dragging');
      d.itemEl.classList.add('lifted');
      document.body.classList.add('proj-drag');
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== d.pointer) return;
      if (!d.active) {
        if (Math.abs(ev.clientY - d.startY) < DRAG_THRESHOLD) return;
        lift();
        if (!d.active) return;
      }
      ev.preventDefault();
      updateY(d, ev.clientY);
      ensureAutoScroll();
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== d.pointer) return;
      if (!d.active) {
        drag.current = null;
        cleanup.current?.();
        return;
      }
      swallow.current = true;
      window.setTimeout(() => (swallow.current = false), 0);
      finish(d, ev.type === 'pointerup');
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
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
    cleanup.current = () => {
      cleanup.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onBlur);
      document.body.classList.remove('proj-drag');
    };
  };

  return { down, clicked: () => swallow.current };
}
