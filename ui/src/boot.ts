/** Wires transport ↔ store ↔ terminals. Called once from main.tsx. */
import { restoreTabs } from './actions';
import { ws } from './api';
import { restoreBoardReload, watchBoardBuild } from './boardreload';
import { isDraftMessage } from './chat/drafts';
import { chatHub, drafts, startChats, viewOf } from './chat/store';
import { report, reportBoardLoad, setDiagContext, startDiag } from './diag';
import { watchDisplayMode } from './lib/appwindow';
import { PHONE_QUERY, isWindowsPath, matches } from './lib/mobile';
import { backEntries } from './lib/phonesessions';
import { ReattachGate } from './lib/reattach';
import { loadHelpers, startHelperLimits } from './helpers';
import { startLimits } from './limits';
import { startStatsSummary } from './stats';
import { startNotifications } from './notify';
import { updateMeDevice } from './remote/access';
import { applyServerSettings, loadCodexModels, loadModels, loadSettings } from './settings';
import { acceptsInput, applyServer, clearAttention, closeCardMenu, closeTab, getState, isLive, openRecord, revived, selectTask, sessionById, sessionsById, setConn, setDockOpen, setPickerOpen, setSettingsTheme, setStatsOpen, subscribe, tabDropped } from './store';
import mobileCss from './styles/mobile.css?inline';
import { terminals } from './terminals';

/** Launch Handler API (Chrome 102+; not in TypeScript's DOM types): launches of the installed app delivered to this window. */
type WindowWithLaunchQueue = Window & { launchQueue?: { setConsumer(consumer: (params: unknown) => void): void } };

export interface BootOptions {
  /**
   * The server closed the connection with WS_CLOSE_UNPAIRED: this device lost its access. The handler is ui-remote's
   * (remote/start.ts → the pairing screen); boot only hands it to the transport and keeps none of its own, so setting
   * `ws.handlers.onUnpaired` after boot() works the same.
   */
  onUnpaired?: () => void;
}

export function boot(opts: BootOptions = {}): void {
  addMobileStyles();
  const reattach = new ReattachGate();
  const restoreBoard = restoreBoardReload();
  const checkBoardBuild = watchBoardBuild();
  let firstState = true;
  /** when the connection dropped (a reconnect goes to the stall journal with its length) */
  let downSince: number | null = null;
  ws.handlers = {
    onOpen: () => {
      setConn('open');
      reattach.opened();
      // the chats open again with the terminals, on the connection's first `state`
      chatHub.connected();
      if (downSince !== null) report({ kind: 'ws-reconnect', ms: Date.now() - downSince });
      downSince = null;
    },
    onClose: () => {
      setConn('closed');
      downSince ??= Date.now();
      drafts.disconnected();
    },
    onServer: (msg) => {
      // the drafts of the chat field (T-148): the store keeps none of them
      if (isDraftMessage(msg)) {
        drafts.receive(msg);
        return;
      }
      // live update of this device's own permissions/info (T-341)
      if (msg.type === 'me') {
        updateMeDevice(msg.device);
        return;
      }
      // live sync of board settings changed on another device (T-364)
      if (msg.type === 'settings') {
        applyServerSettings(msg.settings);
        return;
      }
      // read before the store takes the message: the session ended until now
      const again = msg.type === 'session' && revived(sessionsById(getState().sessions).get(msg.session.session_id), msg.session);
      applyServer(msg);
      if (msg.type === 'session-removed') {
        closeTab(msg.id);
        terminals.close(msg.id);
        drafts.forget(msg.id);
        chatHub.drop(msg.id);
      } else if (msg.type === 'session') {
        // the pty's size now (another board may have taken it): this board takes it back only when the person types
        terminals.noteSize(msg.session.session_id, msg.session.cols, msg.session.rows);
        // Claude Code's agents panel came or went: the terminal gets a taller pty for it or its own size back
        terminals.noteAgents(msg.session.session_id, msg.session.agent_rows);
        // a past conversation gone on with under its id, from this board or another one: the new process's screen
        if (again) terminals.reattach(msg.session.session_id);
        // QED ended it with its task closed, killed manually, or ended on the phone: the tab goes at once
        if (msg.session.parent_session) {
          /* live child subagent: never opens a dock tab; its layer terminal closes when `session-removed` arrives */
        } else if (tabDropped(msg.session)) {
          closeTab(msg.session.session_id);
          terminals.close(msg.session.session_id);
          drafts.forget(msg.session.session_id);
        } else restoreTabs([msg.session]); // a session opened on another device or in another board window
      }
    },
    onState: (state) => {
      reportBoardLoad();
      // drop terminals of sessions the server no longer knows or that should not keep a tab; re-attach the rest
      // only on the first `state` of a connection — the server also sends `state` for a new task or a worktree, and a
      // re-attach resets the terminal. The store's list, the state taken: a session just opened by this board that the
      // state was built too early to have stays (store `fresh`, T-123)
      const st = getState();
      const known = new Set(st.sessions.filter((s) => !tabDropped(s)).map((s) => s.session_id));
      const knownTerm = new Set(known);
      for (const id of st.childSessions.keys()) knownTerm.add(id);
      for (const id of st.dock.tabs) if (!known.has(id)) closeTab(id);
      for (const id of terminals.ids()) if (!knownTerm.has(id)) terminals.close(id);
      for (const s of state.sessions) {
        terminals.noteSize(s.session_id, s.cols, s.rows);
        terminals.noteAgents(s.session_id, s.agent_rows);
      }
      for (const s of state.subagents ?? []) {
        terminals.noteSize(s.session_id, s.cols, s.rows);
        terminals.noteAgents(s.session_id, s.agent_rows);
      }
      const connected = reattach.take();
      if (connected) {
        terminals.reattachAll();
        // every tab's chat asks for what it missed while the connection was down (`since` its last change)
        chatHub.reopen();
      }
      // after the re-attach: every live session has its tab — after a reload, on return to a project (T-080); a tab
      // opened here attaches once (applyState already populated tabs atomically, ensure term-view terminals attach too)
      restoreTabs(state.sessions);
      const after = getState().dock;
      for (const id of after.tabs) {
        if (viewOf(after.views, id) === 'term' && !terminals.has(id)) terminals.open(id);
      }
      if (connected) {
        restoreBoard();
        if (!firstState) {
          setTimeout(() => {
            if (document.hidden) return;
            void loadSettings();
            if (getState().settingsOpen) {
              void loadModels();
              void loadCodexModels();
              void loadHelpers();
            }
          }, 400);
        }
        firstState = false;
        checkBoardBuild();
      }
    },
    onStateSync: () => {
      reportBoardLoad();
      const connected = reattach.take();
      if (!connected) return;
      terminals.reattachAll();
      chatHub.reopen();
      restoreBoard();
      setTimeout(() => {
        if (document.hidden) return;
        void loadSettings();
        if (getState().settingsOpen) {
          void loadModels();
          void loadCodexModels();
          void loadHelpers();
        }
      }, 400);
      firstState = false;
      checkBoardBuild();
    },
    onTerm: (id, bytes) => terminals.write(id, bytes),
    onScrollback: (id, bytes, cols, rows) => terminals.scrollback(id, bytes, cols, rows),
    onChat: (msg) => chatHub.receive(msg),
    onChatUnsupported: () => chatHub.unsupported(),
    // back after a while hidden (T-227): how long the board showed only what it had — a line of the stall journal
    onWake: (ms, what) => report({ kind: 'wake', ms, what }),
  };
  // the only assignment of the handlers object: the device client appends to it after boot (`onUnpaired`, a guard around `onClose`),
  // and WsClient reads `handlers.X` at the moment of each event
  if (opts.onUnpaired) ws.handlers.onUnpaired = opts.onUnpaired;
  terminals.events.onActivity = (id) => clearAttention(id);
  terminals.events.canInput = (id) => {
    const s = getState();
    const child = s.childSessions.get(id);
    if (child) return isLive(child);
    return acceptsInput(s.sessions, id);
  };
  terminals.events.agents = (id) => sessionById(getState(), id)?.agent_rows;
  // the server's system, not this browser's: a session folder like C:\… → ConPTY (a phone, a Mac)
  terminals.events.conpty = (id) => {
    const s = getState();
    const path = sessionById(s, id)?.cwd || s.repo?.root;
    return path ? isWindowsPath(path) : undefined;
  };
  // a phone or a laptop that slept keeps a socket that says «open» and carries nothing (Chrome freezes a hidden page
  // and drops its connections): every way back asks the server at once, and a dead socket is replaced within 5 s
  if (document.hidden) ws.setVisible(false);
  document.addEventListener('visibilitychange', () => {
    // before the page freezes: the draft typed last goes to the other boards now
    if (document.hidden) drafts.flushAll();
    ws.setVisible(!document.hidden);
    if (!document.hidden) terminals.claimActive();
  });
  // back from the cache of pages, unfrozen, a new network: the connection may be gone though it says «open» — a second
  // one opens beside the ping (T-227)
  window.addEventListener('pageshow', (e) => ws.wake(e.persisted));
  document.addEventListener('resume', () => ws.wake(true));
  window.addEventListener('online', () => ws.wake(true));
  window.addEventListener('focus', () => {
    ws.setFocused(true);
    ws.wake();
    terminals.claimActive();
  });
  window.addEventListener('blur', () => ws.setFocused(false));
  // Lightweight trusted UI interaction pulse for the work presence tracker (T-316; throttled in WsClient, silent when hidden)
  const onTrustedUi = (e: Event): void => {
    if (e.isTrusted && !document.hidden) ws.noteTrustedActivity();
  };
  for (const type of ['pointerdown', 'keydown', 'wheel', 'input', 'touchstart'] as const) {
    window.addEventListener(type, onTrustedUi, { capture: true, passive: true });
  }
  watchDisplayMode();
  // the app launched again (the desktop icon) while this window is open: the manifest's `focus-existing` brings this
  // window forward instead of a second one and hands the launch here — QED.exe has just started the server, connect now
  // rather than after the reconnect pause (up to 5 s)
  (window as WindowWithLaunchQueue).launchQueue?.setConsumer(() => ws.wake());
  window.addEventListener('resize', () => terminals.scheduleFit());
  watchViewport();
  watchBack();
  // a phone opens on the board: the terminals take the whole screen there, and the tabs coming back after a reload
  // stand as plates under the board until the person chooses one
  if (matches(PHONE_QUERY)) setDockOpen(false);
  // a chat is open on the server for every tab of the dock (T-053)
  startChats();
  ws.connect();
  startNotifications();
  startLimits();
  startStatsSummary();
  // Codex and Antigravity (T-072): their limits are asked only while one of them is connected
  startHelperLimits();
  // what a stall's line tells of the board (T-208): what it holds and shows
  setDiagContext(() => {
    const s = getState();
    const t = terminals.stats();
    const c = chatHub.stats();
    const shown = s.dock.active ? `${s.dock.views[s.dock.active] ?? 'chat'}${s.dock.open ? '' : ' folded'}` : 'none';
    return `tasks ${s.tasks.length} away ${s.away.length} tabs ${s.dock.tabs.length} shown ${shown} view ${s.view} terms ${t.made}/${t.opened}/gl${t.gl} chats ${c.open}+${c.parked} items ${c.items}`;
  });
  startDiag();
  void loadSettings();
  // Defer model catalog fetch off the initial load path: Settings and Composer also call loadModels() on open (T-282).
  setTimeout(() => {
    if (!document.hidden) void loadModels();
  }, 2_000);
  if (import.meta.env.DEV) {
    // dev-only inspection hook (screenshots / manual checks): window.__qed.getState(), window.__qed.terminals
    (window as unknown as { __qed: unknown }).__qed = { getState, terminals, ws, chats: chatHub };
  }
}

/**
 * The phone layout (styles/mobile.css, ui/design/phone.md) goes after app.css: main.tsx imports this module before the
 * app's stylesheets, so an imported mobile.css would come first and lose to app.css at equal specificity.
 */
function addMobileStyles(): void {
  const style = document.createElement('style');
  style.dataset.qed = 'mobile';
  style.textContent = mobileCss;
  document.head.appendChild(style);
}

/**
 * Back on a phone (Android's gesture or button, the browser's arrow) goes straight to the board (T-122): every open
 * layer — a menu, a window, the terminals, a record, the panel — closes at once, as the owner asked («из терминала сразу
 * на главную», not to the task first), instead of leaving the board (the installed app would close). While a layer is
 * open in the phone layout, one entry of the history stands in front of the board: Back takes it; a layer closed by its
 * own button takes it away.
 *
 * The entry is added only after the person has touched the page since the board's own entry became current (a load or
 * a Back) and while the touch is still fresh (`navigator.userActivation.isActive`). Chrome marks the entry a page stands
 * on as one Back skips when the page adds another without such a touch (its intervention against history traps): the
 * entry the board used to add again right after a Back (the panel still open under the terminals) made the board's own
 * entry skipped — the next Back closed the app. A layer opened without a touch (a notification) gets its entry at the
 * next touch.
 *
 * An action of the person in flight (store `busy`: «Открыть сессию» of the menu «…», «В работу» of a new task) holds the
 * entry too (T-123). Its menu or window closes at once, the terminals open when the server answers: the entry used to go
 * back with the menu, the touch was spent on that Back, and the terminals came up without an entry — Back from them
 * folded the app. Held, the entry passes from the menu to the terminals; an action that opens nothing lets it go when
 * it ends.
 *
 * The list of sessions (T-135, ui/design/phone-sessions.md) has an entry of its own over the session's: Back with the
 * list open over a session closes the list alone — the session stays, and the next Back goes to the board. Opened over
 * the board, the list is the only layer: Back closes it as any layer.
 *
 * A theme of the settings window (T-188, ui/design/settings.md) has an entry of its own over the window's, the same way:
 * Back from a theme goes to the list of themes, the next one closes the window.
 */
function watchBack(): void {
  /** our entries in front of the board's own: 1 — a layer, 2 — the list of sessions / settings theme / menu over list, 3 — a menu over the list over a layer (`backEntries`) */
  let depth = 0;
  /** pops of our own `history.back()`: not a Back of the person */
  let ownPops = 0;
  let ownTimer: ReturnType<typeof setTimeout> | null = null;
  /** a touch, a press or a key of the person since the current entry of the history became current */
  let touched = false;
  /** an open menu or card (`.menu`) lives in its component, not in the store: it is looked up on the page */
  const menuOpen = (): boolean => !!document.querySelector('.menu');
  /** a layer other than the list of sessions and pop-up menus (the list and menus over it are counted apart) */
  const layered = (): boolean => {
    const s = getState();
    return s.settingsOpen || s.statsOpen || !!s.editing || s.newTaskOpen || (s.dock.open && s.dock.tabs.length > 0) || !!s.selected || s.busy.size > 0;
  };
  /** a theme of the settings window is open over its list of themes */
  const settingsTheme = (): boolean => {
    const s = getState();
    return s.settingsOpen && s.settingsTheme !== null;
  };
  /** the inputs that give a page the browser's user activation (the HTML standard's activation triggering input events) */
  const onInput = (e: Event): void => {
    if (!e.isTrusted || (e instanceof KeyboardEvent && e.key === 'Escape')) return;
    touched = true;
  };
  for (const type of ['pointerup', 'touchend', 'mousedown', 'keydown']) window.addEventListener(type, onInput, true);
  const activated = (): boolean => touched && ((navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive ?? true);
  const sync = (): void => {
    const want = matches(PHONE_QUERY) ? backEntries(layered(), getState().pickerOpen || settingsTheme(), menuOpen()) : 0;
    if (want > depth) {
      if (!activated()) return;
      for (; depth < want; depth++) history.pushState({ qedLayer: depth + 1 }, '');
    } else if (want < depth) {
      const back = depth - want;
      depth = want;
      ownPops++;
      // a traversal that never comes (the entry went with a reload) must not swallow the person's next Back
      if (ownTimer) clearTimeout(ownTimer);
      ownTimer = setTimeout(() => (ownPops = 0), 1000);
      history.go(-back);
    }
  };
  subscribe(sync);
  // menus open and close on taps, long-press releases (`pointerup`/`touchend`) and keys: look again once drawn
  const later = (): void => {
    if (matches(PHONE_QUERY)) setTimeout(sync, 0);
  };
  document.addEventListener('click', later, true);
  document.addEventListener('pointerup', later, true);
  document.addEventListener('touchend', later, true);
  document.addEventListener('keydown', later, true);
  window.addEventListener('popstate', () => {
    // the board's own entry is current again: an entry added before the next touch would make Chrome skip it
    touched = false;
    if (ownPops > 0) {
      ownPops--;
      return;
    }
    // a menu over the list of sessions (T-325) closes alone first; the list of sessions over a session (T-135) closes
    // the list alone; a theme of the settings (T-188) goes back to the list of themes
    if (depth >= 2) {
      depth--;
      if (menuOpen()) {
        closeCardMenu();
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
      } else if (settingsTheme()) {
        setSettingsTheme(null);
      } else {
        setPickerOpen(false);
      }
      setTimeout(sync, 0);
      return;
    }
    depth = 0;
    // every layer at once: the windows (settings, editing, «Текст», «Новая задача» — each closes itself and tells the
    // store), the menus, the terminals, a record in the panel, the panel
    for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[open]')) dialog.close();
    closeCardMenu();
    // every other menu closes on Esc (its own listener on the document); the store does not see it — `later` looks again
    if (menuOpen()) document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    const s = getState();
    if (s.statsOpen) setStatsOpen(false);
    if (s.pickerOpen) setPickerOpen(false);
    if (s.dock.open && s.dock.tabs.length > 0) setDockOpen(false);
    if (s.panelRecord) openRecord(null);
    if (s.selected) selectTask(null);
  });
}

/**
 * The height the app may take: Safari on iPhone and iPad keeps the page under the on-screen keyboard (it ignores
 * `interactive-widget=resizes-content`) and scrolls it to the field — the app follows what is visible
 * (`--app-h` / `--app-top`, used under `pointer: coarse` in mobile.css). Chrome on Android shrinks the page itself.
 */
function watchViewport(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement.style;
  const apply = (): void => {
    // pinch zoom moves the visible part over a page that stays put: the app keeps its place and height then
    const zoomed = vv.scale > 1.01;
    root.setProperty('--app-h', `${Math.round(zoomed ? window.innerHeight : vv.height)}px`);
    root.setProperty('--app-top', `${zoomed ? 0 : Math.max(0, Math.round(vv.offsetTop))}px`);
  };
  vv.addEventListener('resize', apply);
  vv.addEventListener('scroll', apply);
  apply();
}
