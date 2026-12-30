import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AGENT_LABEL, CHAT_LABEL, IDLE_ASLEEP_LABEL, SESSION_STATE_LABEL, endReasonLabel, sessionStateLabel } from '@shared/labels';
import { CHAT_BUSY, closeSessionTab, closeTabAsking, exclusive, openChat, openSession, resumeBusy, resumeChat, wakeSession } from '../actions';
import { chatActions, switchStyle } from '../chat/actions';
import { viewOf } from '../chat/store';
import { useChat, useChatSupport, usePendingAsk } from '../chat/useChat';
import { IcChevronDown, IcChevronUp, IcClose, IcPlus, IcRetry, IcState } from '../icons2';
import { agentOf, isIdleAsleep } from '@shared/api';
import { agentWho, chatAgentChoices, glyphTitle } from '../lib/agent';
import { clampDockWidth, newChatHint, type DockLayout } from '../lib/dockplace';
import { shownLabel, shownState, taskHoldOf } from '../lib/sessionstate';
import { PHONE_QUERY, TOUCH_QUERY, matches } from '../lib/mobile';
import { tabPairs } from '../lib/tabclick';
import { truncate } from '../lib/text';
import { clock } from '../lib/time';
import { DOCK_MIN, activateTab, isLive, openTabTask, sessionsById, setDockHeight, setDockOpen, setDockWidth, setPickerOpen, setTabView, tasksById, toggleDock, useStore } from '../store';
import { noAnswerStyle } from '../settings';
import { terminals } from '../terminals';
import { AgentLaunchMenu, openAgentMenuFromEvent, type AgentMenuAt } from './AgentLaunchMenu';
import { ChatView, StyleSwitch, TerminalAskBar, ViewSwitch } from './chat';
import { FloatingChatVoice, useLiveChatVoice } from './chat/Voice';
import { Panel } from './Panel';
import { PastChats } from './PastChats';
import { PhoneSessionBar, PhoneSummaryBar, SessionPicker } from './PhoneSessions';
import { SessionList, SessionTitle } from './SessionList';
import { TerminalKeys } from './TerminalKeys';
import { useDockSwipe } from './useDockSwipe';
import { useMedia } from './useMedia';

/** Why the session ended, without the exit code: the overlay prints «, код N» itself. */
function endText(reason: string | undefined): string {
  const base = (reason ?? '').replace(/ \(exit \d+\)$/, '');
  return !base || /^exit( \d+)?$/.test(base) ? '' : endReasonLabel(base);
}

/** Session id of the tab body under the pointer; «×» and anything off the strip — null. */
function tabAt(target: EventTarget | null): string | null {
  const el = target instanceof Element ? target : null;
  if (!el || el.closest('.tab .x')) return null;
  return el.closest<HTMLElement>('.dock-tabs .tab[data-session]')?.dataset.session ?? null;
}

/**
 * Double click on a tab → the panel of its task (`lib/tabclick.ts`). Listens to every press of the page in the capture
 * phase: the second press may land off the strip, and what it landed on must not see it.
 */
function useTabDoubleClick(): void {
  useEffect(() => {
    const press = tabPairs();
    let swallow = false;
    const stop = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
    };
    const down = (e: MouseEvent) => {
      const r = press(e.button, e.detail, tabAt(e.target));
      swallow = r.swallow;
      if (swallow) stop(e);
      // a phone's open terminals cover the panel: they step back so it is seen
      if (r.open && openTabTask(r.open) && matches(PHONE_QUERY)) setDockOpen(false);
    };
    // the release of a swallowed press; a click from the keyboard (`detail` 0) passes
    const rest = (e: MouseEvent) => {
      if (swallow && e.detail >= 2) stop(e);
    };
    const kinds = ['mouseup', 'click', 'dblclick'] as const;
    document.addEventListener('mousedown', down, true);
    for (const k of kinds) document.addEventListener(k, rest, true);
    return () => {
      document.removeEventListener('mousedown', down, true);
      for (const k of kinds) document.removeEventListener(k, rest, true);
    };
  }, []);
}

/** The chat of the tab on screen (T-053): it re-renders as its chat changes, the rest of the dock does not. */
function ChatPane({ sessionId, phone, touch, visible }: { sessionId: string; phone: boolean; touch: boolean; visible: boolean }) {
  const chat = useChat(sessionId);
  return chat && <ChatView model={chat.model} actions={chat.actions} phone={phone} touch={touch} visible={visible} />;
}

/**
 * Over a terminal: a question or the plan of its session waits for an answer the chat can give (the hook holds it,
 * Claude Code shows no window): answer in the chat, or let Claude Code show its own window here.
 */
function AskBar({ sessionId }: { sessionId: string }) {
  const ask = usePendingAsk(sessionId);
  // the line names the session's agent (T-229, T-249)
  const agent = useStore((s) => agentOf(sessionsById(s.sessions).get(sessionId)));
  if (agent === 'antigravity' && ask?.ask.startsWith('agy-ask:')) return null;
  return (
    ask && (
      <TerminalAskBar
        kind={ask.kind}
        who={agentWho(agent)}
        onChat={() => setTabView(sessionId, 'chat')}
        onTerminal={() => void chatActions(sessionId).answerInTerminal(ask.ask)}
      />
    )
  );
}

/**
 * The sessions of the project: their tabs over the chat or the terminal of the active one. Where it stands is the
 * `layout` (T-108, lib/dockplace.ts): under the board (its height dragged), right of it (its width dragged), not on the
 * board at all («Только вкладка»), or «Сессии» over the whole screen under the header — the list of sessions instead of
 * the tabs, the task's panel on the right. The phone has its own (mobile.css). One element in every layout: the chat
 * keeps its scroll and draft, the terminals their screens, whatever the place.
 */
export function TerminalDock({ layout }: { layout: DockLayout }) {
  const dock = useStore((s) => s.dock);
  const sessions = useStore((s) => s.sessions);
  // a tab that waits only for merge, active release or pre-close done shows it (T-365, T-378)
  const mergeWaits = useStore((s) => s.mergeWaits);
  const releases = useStore((s) => s.releases);
  const merging = useStore((s) => s.merging);
  const releaseMode = useStore((s) => s.repo?.config?.release?.mode);
  const tasks = useStore((s) => s.tasks);
  const selected = useStore((s) => s.selected);
  const chatOpening = useStore((s) => s.busy.has(CHAT_BUSY));
  const settings = useStore((s) => s.settings);
  const repoRoot = useStore((s) => s.repo?.root ?? null);
  const looseNew = settings?.settings.chat_loose === true;
  /** «+» names the chat it opens and both keys (T-214), as in «Сессии» */
  const newChat = newChatHint(looseNew);
  const chatChoices = useMemo(() => chatAgentChoices(settings, looseNew), [settings, looseNew]);
  const plusBtn = useRef<HTMLButtonElement>(null);
  const centerBtn = useRef<HTMLButtonElement>(null);
  const [chatMenu, setChatMenu] = useState<(AgentMenuAt & { center: boolean }) | null>(null);
  const attention = useStore((s) => s.attention);
  const flash = useStore((s) => s.flash);
  const pickerOpen = useStore((s) => s.pickerOpen);
  const statsOpen = useStore((s) => s.statsOpen);
  const liveVoice = useLiveChatVoice();
  const liveVoiceSessionId = liveVoice.phase !== 'idle' ? (liveVoice.source?.sessionId ?? null) : null;
  const [resizing, setResizing] = useState(false);
  /** touch screen: the row of keys under the terminal (TerminalKeys); phone: the open dock takes the screen */
  const touch = useMedia(TOUCH_QUERY);
  const phone = layout === 'phone';
  const whole = layout === 'sessions';
  const right = layout === 'right';
  const canPickAgent = !chatOpening && chatChoices.length > 0;
  useEffect(() => {
    setChatMenu(null);
  }, [repoRoot]);
  /** the server knows the chat (a server from before T-053 — every tab shows its terminal) */
  const support = useChatSupport();
  /** the server knows the styles of answers (T-223): its settings carry the board's one */
  const styles = useStore((s) => !!s.settings && !noAnswerStyle(s.settings));
  const byId = sessionsById(sessions);
  const tById = tasksById(tasks);
  useTabDoubleClick();
  // a sideways swipe over the phone's open terminal or chat goes to the neighbouring session (T-122)
  const swipeRef = useDockSwipe(phone);
  // the window grew out of the phone layout: its list of sessions goes with it, not to come back later
  useEffect(() => {
    if (!phone) setPickerOpen(false);
  }, [phone]);

  const rootRef = useCallback((el: HTMLDivElement | null) => terminals.setRoot(el), []);
  /** the chat or the terminal of the active tab is on screen: «Сессии», or the panel unfolded on the board */
  const shown = whole || (layout !== 'tab' && dock.open);

  useEffect(() => {
    // a tab in the terminal view has its terminal: the tabs a project gets back on return (store `projectDocks`) open
    // theirs anew — attached, with the server's snapshot of the screen. A tab in the chat view has none: no stream of
    // output to the device, and the pty's size stays whose it was (only an open terminal sends its size)
    for (const id of dock.tabs) {
      if (viewOf(dock.views, id, support) === 'term') {
        if (!terminals.has(id)) terminals.open(id);
      } else if (terminals.has(id)) terminals.close(id);
    }
    terminals.show(shown && dock.active && viewOf(dock.views, dock.active, support) === 'term' ? dock.active : null);
  }, [dock.tabs, dock.active, shown, layout, dock.views, support]);

  // the strip scrolls when tabs do not fit (DESIGN §«Правила» п.18): the active tab comes into view by itself
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    strip.current?.querySelector('.tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [dock.active, dock.tabs.length]);

  // drag to resize: the height under the board, the width on its right
  const drag = useRef<{ at: number; size: number } | null>(null);
  const stopResize = useRef<(() => void) | null>(null);
  useEffect(() => () => stopResize.current?.(), []);
  const onResizeDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    stopResize.current?.();
    const box = e.currentTarget.parentElement;
    // in a window lower than the saved height the dock is squeezed (app.css), a narrow one clamps the width: drag from
    // what is on screen
    const shownHeight = box?.querySelector('.dock-body')?.getBoundingClientRect().height;
    const shownWidth = box?.getBoundingClientRect().width;
    drag.current = right
      ? { at: e.clientX, size: shownWidth ? Math.min(dock.width, shownWidth) : dock.width }
      : { at: e.clientY, size: shownHeight ? Math.min(dock.height, shownHeight) : dock.height };
    setResizing(true);
    const move = (ev: PointerEvent) => {
      if (!drag.current) return;
      if (right) setDockWidth(clampDockWidth(drag.current.size + (drag.current.at - ev.clientX), window.innerWidth));
      else setDockHeight(Math.min(window.innerHeight - 160, Math.max(DOCK_MIN, drag.current.size + (drag.current.at - ev.clientY))));
    };
    const cleanup = () => {
      stopResize.current = null;
      drag.current = null;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    const up = () => {
      cleanup();
      setResizing(false);
    };
    stopResize.current = cleanup;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  const active = dock.active ? byId.get(dock.active) : undefined;
  const dead = active && !isLive(active);
  // Fold on entry to an empty bottom panel. The arrow and Ctrl+J can still open it at the saved height.
  const emptyBottom = layout === 'bottom' && !dock.tabs.length;
  useEffect(() => {
    if (emptyBottom) setDockOpen(false);
  }, [emptyBottom, repoRoot]);
  const closed = !whole && (!dock.open || (phone && dock.tabs.length === 0));
  // under the board the height is the dragged one; the phone's open dock takes the whole screen (mobile.css), the right
  // column and «Сессии» — the height of the window
  const bodyStyle = layout === 'bottom' ? { height: dock.height } : undefined;
  /** what the tab on screen shows: its chat (by default) or its terminal */
  const view = active ? viewOf(dock.views, active.session_id, support) : 'chat';
  /** «Чат | Терминал» of the tab on screen; a server without the chat has terminals only */
  const viewSwitch = active && !closed && support !== 'no' && (
    <ViewSwitch view={view} compact={phone} onChange={(v) => setTabView(active.session_id, v)} />
  );
  /** «Обычный · Суть · СДВГ» of the live tab on screen (T-223): the PC's strip; the phone has it in the field's menu.
   *  A server from before the styles knows no such route — no buttons then; a session of another agent has them too
   *  (T-229, T-249): its driver takes the new style itself */
  const styleSwitch = active && !closed && !phone && isLive(active) && styles && <StyleSwitch session={active} onPick={(s) => switchStyle(active.session_id, s)} />;

  const showCenter = !closed && !dock.tabs.length;
  useEffect(() => {
    if (chatMenu && (phone || !chatChoices.length || (chatMenu.center ? !showCenter : whole))) setChatMenu(null);
  }, [whole, phone, chatChoices.length, chatMenu, showCenter]);

  const chatButton = (center: boolean) => (
    <button
      ref={center ? centerBtn : plusBtn}
      className={center ? 'btn primary' : 'btn icon ghost'}
      disabled={chatOpening}
      title={chatChoices.length ? `${newChat.title}\nПравая кнопка — выбор агента` : newChat.title}
      aria-label={center ? undefined : newChat.label}
      aria-haspopup={chatChoices.length ? 'menu' : undefined}
      aria-expanded={chatChoices.length ? chatMenu?.center === center : undefined}
      onClick={() => void exclusive(CHAT_BUSY, () => openChat())}
      onContextMenu={(e) => {
        const next = openAgentMenuFromEvent(e, canPickAgent);
        if (next) setChatMenu({ ...next, center });
      }}
    >
      <IcPlus />{center && ' Новый чат'}
    </button>
  );

  return (
    <section className={`dock${closed ? ' closed' : ''}`} aria-label="Терминалы">
      <div className={`dock-resizer${resizing ? ' active' : ''}`} onPointerDown={onResizeDown} title={right ? 'Потяни, чтобы изменить ширину' : 'Потяни, чтобы изменить высоту'} />
      {/* «Сессии»: the list instead of the tabs, left of the session (the elements around `.dock-main` come and go — it
          keeps its place, and the chat and the terminals inside it stay as they are) */}
      {whole && <SessionList />}
      <div className="dock-main">
        <div className="dock-tabs">
          {/* the phone (T-135, ui/design/phone-sessions.md): over its open session one strip — «←», the number, the title
              with the dots of every session, the waiting ones, the view; under the board the summary and «+ Чат». The list
              of sessions drops from the strip or rises from the summary */}
          {phone && !closed && <PhoneSessionBar sessionId={dock.active} viewSwitch={viewSwitch} />}
          {phone && closed && <PhoneSummaryBar />}
          {whole && active && <SessionTitle sessionId={active.session_id} />}
          {!whole && !phone && (
            <div
              className="tabs"
              role="tablist"
              ref={strip}
              onWheel={(e) => {
                // an ordinary mouse wheel turns vertically: let it scroll the strip sideways
                const el = e.currentTarget;
                if (el.scrollWidth > el.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) el.scrollLeft += e.deltaY;
              }}
            >
              {dock.tabs.map((id, i) => {
                const s = byId.get(id);
                const t = s?.task ? tById.get(s.task) : undefined;
                // a tab without a task is always a chat (a task-less session from outside QED never gets a tab), even
                // after a server restart dropped its `chat` mark: «Чат» and the name Claude Code gave it (T-060), else
                // the time it was opened — either tells two chats apart
                const chatAt = s && !s.task ? clock(s.started) : null;
                const chatName = chatAt !== null ? s?.chat_title : undefined;
                const live = isLive(s);
                // `chat-tab`: a chat known by its time only — the time must not shrink; a named one shrinks as a task's does
                const cls = ['tab', chatAt !== null && !chatName ? 'chat-tab' : '', id === dock.active ? 'on' : '', live ? '' : 'dead', id === flash ? 'flash' : ''].filter(Boolean).join(' ');
                const hold = s ? taskHoldOf(s, { tasks: tById, mergeWaits, releases, merging, releaseMode }) : undefined;
                const st = live ? shownState(s!, hold) : s?.state === 'crashed' ? 'crashed' : s?.state === 'ended' ? 'ended' : null;
                const who =
                  chatAt !== null ? `${CHAT_LABEL} без задачи${chatName ? ` «${chatName}»` : ''}, начат ${chatAt}` : `${s?.task ?? id}${t ? ' ' + t.title : ''}`;
                return (
                  <div
                    key={id}
                    className={cls}
                    role="tab"
                    aria-selected={id === dock.active}
                    data-session={id}
                    onClick={() => {
                      activateTab(id);
                      // chosen by the person: the pty takes this board's size (another board may have it)
                      terminals.claimFor(id);
                    }}
                    title={`${who} · ${id === liveVoiceSessionId ? 'Идёт запись · ' : ''}${s ? (live ? shownLabel(s, hold) : sessionStateLabel(s)) : '?'} · Ctrl+${i + 1}${t ? ' · двойной щелчок — раздел задачи' : ''}`}
                  >
                    {id === liveVoiceSessionId ? <i className="kid-dot" aria-hidden="true" /> : attention.has(id) && <span className="dot8 warn" />}
                    <IcState state={st} title={glyphTitle(s, st, hold)} />
                    {chatAt !== null ? (
                      <>
                        <span className="chat-word">{CHAT_LABEL}</span>
                        <span className={chatName ? 't named' : 't'}>{chatName ? truncate(chatName, 22) : chatAt}</span>
                      </>
                    ) : (
                      <>
                        <span className="id">{s?.task ?? id.slice(0, 8)}</span>
                        {t && <span className="t">{truncate(t.title, 22)}</span>}
                      </>
                    )}
                    <button
                      className="x"
                      title={live ? (chatAt !== null ? 'Остановить чат и закрыть' : 'Остановить сессию и закрыть') : 'Закрыть'}
                      onClick={(e) => {
                        e.stopPropagation();
                        void closeTabAsking(id);
                      }}
                    >
                      <IcClose size={16} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {/* outside the scrolling strip: «+» stays in reach however many tabs there are; in «Сессии» the chats are over
              the list. The PC: a group of the chats — a new one and the past ones on one plate (ui/design/dock-bar.md) */}
          {!whole && !phone && (
            <div className="tools">
              <div className="dock-group">
                {chatButton(false)}
                <PastChats phone={false} />
              </div>
            </div>
          )}
          {/* the PC: groups, each a plate of its own (ui/design/dock-bar.md) — the view of the open tab, the panel's fold;
              the limits and «Ждут тебя» are in the header, on screen in every layout (T-108) */}
          {!phone && (
            <div className="right">
              {styleSwitch}
              {viewSwitch}
              {!whole && (
                <div className="dock-group">
                  <button className="btn icon ghost" onClick={toggleDock} aria-expanded={!closed} aria-label={closed ? 'Развернуть терминалы' : 'Свернуть терминалы'} title={closed ? 'Развернуть терминалы (Ctrl+J)' : 'Свернуть терминалы (Ctrl+J)'}>
                    {closed ? <IcChevronUp /> : <IcChevronDown />}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
        <div className="dock-body" ref={swipeRef} style={bodyStyle}>
          {/* Keep Antigravity's feed laid out under its terminal. Rebuilding or display-hiding the scrolling rows
              makes Chrome skip their text on the first paint when returning to the chat. */}
          {active && (view === 'chat' || (agentOf(active) === 'antigravity' && support !== 'no')) && (
            <div key={active.session_id} className="chat-host" inert={!shown || view !== 'chat'} style={{ position: 'absolute', inset: 0 }}>
              <ChatPane sessionId={active.session_id} phone={phone} touch={touch} visible={shown && view === 'chat'} />
            </div>
          )}
          <div ref={rootRef} hidden={view !== 'term'} style={{ position: 'absolute', inset: 0, background: 'var(--bg-0)' }} />
          {active && view === 'term' && support !== 'no' && <AskBar key={`ask:${active.session_id}`} sessionId={active.session_id} />}
          {shown && !statsOpen && (!active || view === 'term') && <FloatingChatVoice className="in-term" />}
          {showCenter && <div className="dock-empty">{chatButton(true)}</div>}
          {/* the chat draws the end of its session in place of its field (with «Продолжить» / «Закрыть»): the line over
              the terminal is the terminal's only */}
          {dead && active && view === 'term' && (
            <div className="term-overlay">
              {isIdleAsleep(active) ? (
                <>
                  <span>
                    Сессия {IDLE_ASLEEP_LABEL}
                    <span className="dim"> · напиши в чат или разбуди</span>
                  </span>
                  <button className="btn sm" onClick={() => void exclusive(resumeBusy(active.session_id), () => wakeSession(active.session_id))}>
                    <IcRetry size={16} /> разбудить
                  </button>
                </>
              ) : (
                <>
                  <span>
                    {active.state === 'crashed' ? SESSION_STATE_LABEL.crashed : SESSION_STATE_LABEL.ended}
                    {active.exit_code != null && (
                      <>
                        , код <span className="code">{active.exit_code}</span>
                      </>
                    )}
                    {endText(active.end_reason) && <span className="dim"> · {endText(active.end_reason)}</span>}
                  </span>
                  {/* a task goes on with its last conversation (T-075: the server picks it, `claude --resume`) */}
                  {active.task && (
                    <button
                      className="btn sm"
                      onClick={() => {
                        const t = active.task;
                        if (t) void exclusive(t, () => openSession(t));
                      }}
                    >
                      <IcRetry size={16} /> продолжить
                    </button>
                  )}
                  {/* a chat goes on where it stopped (T-060): the same conversation, `claude --resume` */}
                  {!active.task && (
                    <button className="btn sm" onClick={() => void exclusive(resumeBusy(active.session_id), () => resumeChat(active.session_id))}>
                      <IcRetry size={16} /> продолжить
                    </button>
                  )}
                </>
              )}
              <button className="btn sm ghost" onClick={() => void closeSessionTab(active.session_id, false)}>
                закрыть
              </button>
            </div>
          )}
        </div>
        {touch && !closed && active && view === 'term' && <TerminalKeys session={active} />}
      </div>
      {/* «Сессии»: the task of the session on the right — the board's panel; a chat has none */}
      {whole && selected && <Panel fixed />}
      {/* the phone's list of sessions (T-135): from the strip over the session, or from the summary under the board */}
      {phone && pickerOpen && <SessionPicker top={!closed} />}
      {!phone && (
        <AgentLaunchMenu
          at={chatMenu}
          choices={chatChoices}
          disabled={chatOpening}
          trigger={chatMenu?.center ? centerBtn : plusBtn}
          heading={newChat.label}
          ariaLabel={newChat.label}
          itemLabel={(agent) => AGENT_LABEL[agent]}
          icon={<IcPlus />}
          onPick={(agent) => void exclusive(CHAT_BUSY, () => openChat(undefined, undefined, agent))}
          onClose={() => setChatMenu(null)}
        />
      )}
    </section>
  );
}
