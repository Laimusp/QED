import { useEffect, type CSSProperties } from 'react';
import { CHAT_BUSY, exclusive, openChat, openOtherChat } from './actions';
import { Board } from './components/Board';
import { Brand } from './components/Brand';
import { CardActions } from './components/CardActions';
import { EditTask } from './components/EditTask';
import { Graph } from './components/Graph';
import { Header } from './components/Header';
import { LimitSleepWindow } from './components/LimitSleep';
import { useMedia, useWindowWidth } from './components/useMedia';
import { NewTaskButton, NewTaskSheet } from './components/NewTask';
import { Panel } from './components/Panel';
import { RepoPicker } from './components/RepoPicker';
import { ServerStopped } from './components/ServerStopped';
import { Settings } from './components/Settings';
import { StatsView } from './components/StatsView';
import { TaskInput } from './components/TaskInput';
import { TerminalDock } from './components/TerminalDock';
import { Toasts } from './components/Toasts';
import { FloatingChatVoice, useChatVoiceEscape } from './components/chat/Voice';
import { BuildCard } from './components/BuildCard';
import { TrustCard } from './components/TrustCard';
import { UpdateOutcome } from './components/UpdateButton';
import { appWindowKey, dismissDialog, isAppWindow, macEscape } from './lib/appwindow';
import { RIGHT_QUERY, clampDockWidth, dockLayout, panelFloats, shortcutOf } from './lib/dockplace';
import { PHONE_QUERY, matches } from './lib/mobile';
import { stopClaude } from './chat/actions';
import { chatHub } from './chat/store';
import { isVoiceHotkeyCapturing } from './voice/hotkey';
import { activateNeighbour, activateTabIndex, escStopsSession, getState, inSessions, openRecord, revealSessions, selectTask, setNewTaskOpen, setSearch, setStatsOpen, toggleDock, toggleSessions, useStore } from './store';

function inTerminal(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest('.xterm');
}
/** Esc in the chat (T-053) is the chat's own: it stops Claude or closes an agent's conversation. */
function inChat(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest('.chat');
}
function inTextField(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
}
/**
 * A layer that closes on Esc by itself: a menu or card (`.menu` — an agent's conversation in the chat too), any open
 * settings or edit window, the phone's list of sessions (T-135); a card or a row in the air.
 */
function layerOpen(): boolean {
  const s = getState();
  if (s.settingsOpen || s.editing || s.pickerOpen) return true;
  const body = document.body.classList;
  if (body.contains('card-drag') || body.contains('proj-drag')) return true;
  return !!document.querySelector('.menu');
}

/** A click in a modal can leave focus on the body. The backdrop still belongs to the top dialog. */
function activeDialog(target: EventTarget | null): HTMLDialogElement | null {
  const focused = target instanceof Element ? target.closest<HTMLDialogElement>('dialog[open]') : null;
  if (focused) return focused;
  const open = document.querySelector<HTMLDialogElement>('dialog[open]');
  if (!open) return null;
  return document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest<HTMLDialogElement>('dialog[open]') ?? open;
}

/**
 * The board in its own window (the installed app, `chrome --app=`): the browser's shortcuts that would close the window,
 * open another one or take the focus to its «⋮» menu are cancelled; Alt+F4 stays the browser's (lib/appwindow.ts).
 * Before every other handler: the capture phase on window comes first, xterm's own listeners come later.
 */
function guardAppWindow(e: KeyboardEvent): void {
  if (appWindowKey(e, inTerminal(e.target), isAppWindow()) === 'block') e.preventDefault();
}

function useShortcuts() {
  useEffect(() => {
    // Choose the owner before anything closes. Act on the way back up only if no inner control took Esc.
    const pendingEsc = new WeakMap<KeyboardEvent, HTMLDialogElement | 'stop'>();
    const dialogShortcuts = new WeakSet<KeyboardEvent>();
    const onKey = (e: KeyboardEvent) => {
      guardAppWindow(e);
      // While capturing a custom voice shortcut in Settings, let the capture box receive every key (including Ctrl+Q/W and Esc)
      if (isVoiceHotkeyCapturing()) return;
      // Ctrl+1..9 — a session by its number, Ctrl+PgUp / Ctrl+PgDn — the one before or after; Ctrl+J and Ctrl+` — fold
      // the panel (Ctrl+J stays Claude Code's in the terminal); Ctrl+Tab and Ctrl+Shift+F — the board ↔ «Сессии» from
      // anywhere, the terminal too (T-108, lib/dockplace.ts); Ctrl+Q — a new chat (T-152), Ctrl+W — one of the other kind:
      // in the project or without one (T-214). The phone has its own panel and no «Сессии»
      const key = matches(PHONE_QUERY) ? null : shortcutOf(e, inTerminal(e.target));
      if (key && document.querySelector('dialog[open]')) {
        // Let the dialog use the shortcut first (e.g. Ctrl+PgUp in a workbook).
        dialogShortcuts.add(e);
        return;
      }
      if (key) {
        e.preventDefault();
        e.stopPropagation();
        // the edit window is modal and its text owns the keyboard: nothing switches behind it (nor does the browser
        // open its own Ctrl+J / Ctrl+1 instead)
        if (getState().editing) return;
        // a new chat (T-152): its tab in front, the field ready for words; a held key opens one, not a row of them
        if (key.kind === 'chat') {
          if (!e.repeat) void exclusive(CHAT_BUSY, key.other ? openOtherChat : () => openChat());
        } else if (key.kind === 'sessions') toggleSessions();
        else if (key.kind === 'dock') {
          // «Сессии» and «Только вкладка» have no panel to fold
          const s = getState();
          if (s.view !== 'sessions' && s.dock.place !== 'tab') toggleDock();
        } else {
          if (key.kind === 'tab') activateTabIndex(key.index);
          else activateNeighbour(key.step);
          // a session chosen by the keys is to be seen: with «Только вкладка» — in «Сессии»
          if (getState().dock.active) revealSessions();
        }
        return;
      }
      // Esc in the terminal is Claude Code's; while a card is in the air it cancels the drag (useCardDrag)
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229 && !inTerminal(e.target)) {
        const mac = macEscape(e);
        // Holding Esc after going back must not stop the parent or dismiss another window.
        if (mac && e.repeat) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        const dialog = activeDialog(e.target);
        if (dialog) {
          // Give inner controls (e.g. a cell editor) the first chance. A native list keeps its own Esc.
          if (mac && !(CSS.supports('selector(select:open)') && dialog.querySelector('select:open'))) pendingEsc.set(e, dialog);
          return;
        }
        // one Esc — one layer: an open menu or card, the settings window, the edit window or a picture of the task closes
        // itself, the panel stays; a text field keeps its Esc (the chat's field stops Claude itself, Composer.tsx)
        if (layerOpen()) {
          // A menu may stop propagation before the event bubbles back to the window.
          if (mac) e.preventDefault();
          return;
        }
        if (inTextField(e.target)) return;
        const s = getState();
        if (s.statsOpen) {
          e.preventDefault();
          setStatsOpen(false);
          return;
        }
        // «Сессии» is a section, not a layer (T-220): the task on the right stays; Esc anywhere else in it — the chat's
        // feed, the list, the panel — stops Claude of the shown session, as «Стоп»
        if (inSessions(s)) {
          pendingEsc.set(e, 'stop');
          return;
        }
        // the board: Esc in the chat is the chat's own (T-053)
        if (inChat(e.target)) return;
        if (mac && (s.panelRecord || s.selected)) e.preventDefault();
        if (s.panelRecord) openRecord(null);
        else if (s.selected) selectTask(null);
      }
    };
    const onBubble = (e: KeyboardEvent) => {
      if (dialogShortcuts.has(e)) return e.preventDefault();
      const owner = pendingEsc.get(e);
      if (!owner || e.defaultPrevented) return;
      if (owner !== 'stop') return dismissDialog(e, owner);
      const id = escStopsSession(getState());
      // a server older than the chat has no way for the board's Esc: its terminal takes the key
      if (!id || chatHub.support() === 'no') return;
      e.preventDefault();
      void stopClaude(id);
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keydown', onBubble);
    // a lone Alt moves the focus out of the page on its release
    window.addEventListener('keyup', guardAppWindow, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keydown', onBubble);
      window.removeEventListener('keyup', guardAppWindow, true);
    };
  }, []);
}

export function App() {
  const loaded = useStore((s) => s.loaded);
  const repo = useStore((s) => s.repo);
  const conn = useStore((s) => s.conn);
  const stored = useStore((s) => s.view);
  const place = useStore((s) => s.dock.place);
  const dockOpen = useStore((s) => s.dock.open);
  const hasTabs = useStore((s) => s.dock.tabs.length > 0);
  const hasTasks = useStore((s) => s.tasks.length > 0);
  const dockWidth = useStore((s) => s.dock.width);
  const selected = useStore((s) => s.selected);
  const settingsOpen = useStore((s) => s.settingsOpen);
  const statsOpen = useStore((s) => s.statsOpen);
  const editing = useStore((s) => s.editing);
  const stopped = useStore((s) => s.serverStopped);
  const newTask = useStore((s) => s.newTaskOpen);
  /** the phone: a floating «Новая задача» and its sheet instead of the field at the top (ui/design/phone.md §«Вёрстка телефона») */
  const phone = useMedia(PHONE_QUERY);
  /** room for the board and the right column (RIGHT_MIN_WINDOW); narrower — «Справа» stands under the board */
  const wide = useMedia(RIGHT_QUERY);
  const width = useWindowWidth();
  /** the phone has no «Сессии»: the choice made on the PC shows the board there */
  const sessions = !phone && stored === 'sessions';
  /** under «Сессии» lies the board: Ctrl+Tab goes back to it */
  const view = stored === 'graph' ? 'graph' : 'board';
  const layout = dockLayout(place, { phone, sessions, wide, open: dockOpen });
  useShortcuts();
  useChatVoiceEscape();
  // the window grew out of the phone layout with the sheet open: the sheet goes with the layout, not to come back later;
  // into it — the search goes: the phone has no field to see or clear it, and it would empty every tab
  useEffect(() => {
    if (!phone && newTask) setNewTaskOpen(false);
    if (phone && getState().search) setSearch('');
  }, [phone, newTask]);

  // switched off from the settings: not the board with «нет связи», but what happened and how to start it again
  if (stopped) return <ServerStopped />;
  if (!loaded) {
    return (
      <div className="picker">
        <div className="box" style={{ alignItems: 'center' }}>
          <Brand />
          <div className="dim">{conn === 'closed' ? 'сервер QED недоступен — переподключаюсь…' : 'подключение…'}</div>
        </div>
      </div>
    );
  }
  // settings are not tied to a project: an open window stays open when the server drops the project
  const settings = settingsOpen && <Settings />;
  if (!repo) {
    return (
      <>
        <RepoPicker />
        <UpdateOutcome />
        <Toasts />
        {/* the server older than its build (T-193): on the picker too — a server may run without a project */}
        <div className="float-cards">
          <BuildCard />
        </div>
        {settings}
        <LimitSleepWindow />
      </>
    );
  }
  // «Сессии» lies over the board (ui/design/sessions.md): the board stays laid out under it — its columns keep their scroll for
  // the way back — and the panel of the task moves into «Сессии», beside the session
  const floatsPanel = panelFloats(layout, width, dockWidth);
  const app = ['app', layout !== 'phone' && `dock-${layout}`, floatsPanel && 'panel-float', statsOpen && 'stats-open'].filter(Boolean).join(' ');
  const style = layout === 'right' ? ({ '--dock-w': `${clampDockWidth(dockWidth, width)}px` } as CSSProperties) : undefined;
  const dockShown = layout === 'sessions' || (layout !== 'tab' && dockOpen && (!phone || hasTabs));
  const showFallbackVoice = statsOpen || (!dockShown && !(phone && selected));
  const fallbackVoiceClass = statsOpen
    ? 'in-float in-stats'
    : phone
      ? `in-float in-phone-board${view === 'board' || !hasTasks ? ' above-fab' : ''}`
      : [
          'in-float',
          selected && !sessions && !floatsPanel && width >= 1100 ? 'beside-panel' : '',
          layout === 'bottom' && !dockOpen ? 'over-dock' : '',
        ]
          .filter(Boolean)
          .join(' ');
  return (
    <div className={app} style={style}>
      <Header />
      {statsOpen && <StatsView />}
      {/* keyed by repo: draft text and pasted images from one project never leak into another (T-427) */}
      {!phone && <TaskInput key={repo.root} />}
      <main className="workspace">
        {/* keyed by repo: optimistic columns and timers of one repo never leak into another with the same task ids */}
        {view === 'board' ? <Board key={repo.root} /> : <Graph key={repo.root} />}
        {selected && !sessions && <Panel />}
        {phone && (view === 'board' || !hasTasks) && <NewTaskButton />}
      </main>
      <TerminalDock layout={layout} />
      {showFallbackVoice && <FloatingChatVoice className={fallbackVoiceClass} />}
      {/* the menu of the right mouse button on a card: in the window's layer, never clipped by a column */}
      <CardActions />
      {/* the end of an update of QED (T-184): the reload and its toast — on the picker too, a server may come up without a project */}
      <UpdateOutcome />
      <Toasts />
      {/* one column under the header: the server older than its build (T-193) over the commands of the project's
          config.yaml waiting for «Разрешить» (T-185; keyed by repo, «Не сейчас» is per project) */}
      <div className="float-cards">
        <BuildCard />
        <TrustCard key={repo.root} />
      </div>
      {settings}
      {/* the agents sleep at the limit (T-101): once per sleep, over everything */}
      <LimitSleepWindow />
      {/* keyed by repo and task: another task (or the same number in another project) never inherits a draft */}
      {editing && <EditTask key={`${repo.root}\u0000${editing}`} id={editing} />}
      {/* keyed by repo: a draft typed for one project is not created in another */}
      {phone && newTask && <NewTaskSheet key={repo.root} />}
    </div>
  );
}
