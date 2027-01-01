/**
 * A session as a chat (T-053, ui/design/chat.md): the person's messages, Claude's text, calls folded into quiet rows, agents,
 * Claude's questions and plan as cards with buttons, the field at the bottom. Drawn for the screen it is on — the
 * terminal of the same session opens by the «Чат | Терминал» switch of the dock.
 *
 *   ┌ .chat (fills its positioned parent: .dock-body) ──────────────────────────────┐
 *   │ .chat-main → .chat-scroll → .chat-col (≤ 760, centred): start, entries, «работает» │
 *   │ .chat-bottom: the field (Composer), the agents over it                          │
 *   │ .chat-layer — an agent's conversation over all of it                           │
 *   └────────────────────────────────────────────────────────────────────────────────┘
 *
 * Pure by props: the data side (`ui/src/chat/`) gives `model` and `actions`; the store is read only for names (the task's
 * title, Claude Code's model list) and the links of task numbers in the text.
 */
import { Activity, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { AGENT_CAPS, agentOf, type ChatItem } from '@shared/api';
import { RECORD_STATUS_LABEL, TASK_STATUS_LABEL } from '@shared/labels';
import type { ChatActions, ChatModel } from '../../chat/types';
import { isStashKey } from '../../chat/stash';
import { IcSpinner, IcTerminal } from '../../icons2';
import {
  IDLE_DROP_OVERLAY,
  buildDropOverlayState,
  dropEffectForStatus,
  extractDroppedFiles,
  hasFilePayload,
  inspectDragTransfer,
  isBoardDragActive,
  isInternalDragActive,
  isPointOutsideRect,
  nextDragDepth,
  partitionDroppedFiles,
  retainInternalDragGuard,
  sameDropOverlayState,
  type ChatDropOverlayState,
  type ChatDropTarget,
} from '../../lib/chatdrop';
import { createDoubleTap, type DoubleTapController } from '../../lib/doubletap';
import { motionMs } from '../../lib/motion';
import { goToSession } from '../../actions';
import { getState, openRecord, recordsById, selectTask, sessionsById, setDockOpen, tasksById, useStore } from '../../store';
import type { RefResolver } from '../Markdown';
import { WinterDust } from '../Winter';
import { AgentLayer } from './AgentLayer';
import { ChatDropOverlay } from './ChatDropOverlay';
import { LiveAgentLayer } from './LiveAgentLayer';
import { Composer } from './Composer';
import { emptyDraft, type AskDraft } from './ask';
import { AskContext, ChatEnvContext, QuickAnswersContext, SessionStateContext, type AskEnv, type ChatEnv, type PendingAsk } from './env';
import { buildFeed } from './feed';
import { StartMarker, WorkingLine, showsWork } from './Messages';
import { deriveQuickQuestionStates } from './quick';
import { TOUCH_REWIND_SKIP, canRewindTo, currentConversation, rewindEntryItem, rewindOpen } from './rewind';
import { RewindPoint, type RewindPointAt } from './RewindPoint';
import { Scroller } from './Scroller';
import { FloatingChatVoice, chatVoice, subscribeVoiceLayerJump, useLiveChatVoice } from './Voice';

export interface ChatViewProps {
  model: ChatModel;
  actions: ChatActions;
  /** The terminal can cover the feed; only the visible view owns the field, menus and their key handlers. */
  visible?: boolean;
  /** the phone layout (PHONE_QUERY): the chat takes the screen, the field stands 16 px off its rounded edges */
  phone: boolean;
  /** a touch screen (TOUCH_QUERY): Enter makes a new line, targets of 40–44, no hover */
  touch: boolean;
  /** rendered inside `<LiveAgentLayer>` for a live child subagent (T-274) */
  inLayer?: boolean;
  /** return callback to parent chat when `inLayer` is true */
  onLayerBack?: () => void;
}

/** How long the conversation loads before the chat says so (T-205): a word that flashes for a frame reads as a wait. */
export const LOADING_WORD_MS = 400;

/** true once `on` has held for `ms`; false at once when it goes. */
function useLater(on: boolean, ms: number): boolean {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!on) {
      setLate(false);
      return;
    }
    const t = setTimeout(() => setLate(true), ms);
    return () => clearTimeout(t);
  }, [on, ms]);
  return on && late;
}

/** The data side may build new actions on every change: the chat keeps one object that calls the latest ones. */
function useStableActions(actions: ChatActions, onQuickSent?: () => void): ChatActions {
  const latest = useRef(actions);
  latest.current = actions;
  const quickSent = useRef(onQuickSent);
  quickSent.current = onQuickSent;
  return useMemo<ChatActions>(
    () => ({
      send: (t, p, f, pastes) => latest.current.send(t, p, f, pastes),
      replyQuestion: async (r) => {
        const ok = await latest.current.replyQuestion(r);
        if (ok) quickSent.current?.();
        return ok;
      },
      stop: () => latest.current.stop(),
      takeReturned: (id) => latest.current.takeReturned(id),
      commands: () => latest.current.commands(),
      rewind: (to, files) => latest.current.rewind(to, files),
      profile: (p, m) => latest.current.profile(p, m),
      style: (s) => latest.current.style(s),
      codex: (c) => latest.current.codex(c),
      agy: (c) => latest.current.agy(c),
      answer: (a, x) => latest.current.answer(a, x),
      approvePlan: (a) => latest.current.approvePlan(a),
      rejectPlan: (a, f) => latest.current.rejectPlan(a, f),
      answerInTerminal: (a) => latest.current.answerInTerminal(a),
      permit: (a, allow) => latest.current.permit(a, allow),
      loadOlder: () => latest.current.loadOlder(),
      openAgent: (id) => latest.current.openAgent(id),
      closeAgent: (id) => latest.current.closeAgent(id),
      retry: (id) => latest.current.retry(id),
      discard: (id) => latest.current.discard(id),
      openTerminal: () => latest.current.openTerminal(),
      fileUrl: (f, d, t, i) => latest.current.fileUrl(f, d, t, i),
      userImageUrl: (item, index) => latest.current.userImageUrl(item, index),
      fileTicket: (f, i) => latest.current.fileTicket(f, i),
      openFile: (f, i) => latest.current.openFile(f, i),
      saveFile: (f, b, e, i) => latest.current.saveFile(f, b, e, i),
      fileDb: (f, a, i) => latest.current.fileDb(f, a, i),
      restart: () => latest.current.restart(),
      closeTab: () => latest.current.closeTab(),
    }),
    [],
  );
}

/**
 * Task and record numbers in Claude's text as links: a click opens the task's panel (the record in it) — on the phone
 * the terminals step aside so it is seen (the dock covers the board); «Сессии» shows the panel beside the chat.
 */
function useChatRefs(phone: boolean): RefResolver {
  const phoneNow = useRef(phone);
  phoneNow.current = phone;
  // Read live store maps on demand without subscribing the whole ChatView to unrelated board updates (T-282).
  return useCallback((id: string) => {
    const s = getState();
    const byTask = tasksById(s.tasks);
    const away = () => {
      if (phoneNow.current) setDockOpen(false);
    };
    const t = byTask.get(id);
    if (t)
      return {
        title: `${t.title} — ${TASK_STATUS_LABEL[t.status]}`,
        onOpen: () => {
          selectTask(t.id);
          away();
        },
      };
    const r = recordsById(s.records).get(id);
    if (!r || !byTask.has(r.task)) return null;
    return {
      title: `${r.title} — ${RECORD_STATUS_LABEL[r.status]}`,
      onOpen: () => {
        selectTask(r.task);
        openRecord(r.id);
        away();
      },
    };
  }, []);
}

export function ChatView({ model, actions, phone, touch, visible = true, inLayer = false, onLayerBack }: ChatViewProps) {
  /** sends of the person: each takes the feed to its bottom (Scroller `stickKey`) */
  const [sent, setSent] = useState(0);
  const onSent = useCallback(() => setSent((n) => n + 1), []);
  const stable = useStableActions(actions, onSent);
  const refs = useChatRefs(phone);
  const sid = model.session.session_id;
  /** opened agent conversations, the top one shown (an agent's agent opens over its parent's) */
  const [stack, setStack] = useState<string[]>([]);
  const shownSid = useRef(sid);
  if (shownSid.current !== sid) {
    shownSid.current = sid;
    if (stack.length) setStack([]);
  }
  const agentsNow = useRef(model.agents);
  agentsNow.current = model.agents;
  const openAgent = useCallback(
    (id: string) => {
      // Live child subagent opens via `chatHub.watchLive` in `<LiveAgentLayer>`, not read-only `chat-agent`
      if (!agentsNow.current.find((a) => a.id === id)?.session_id) stable.openAgent(id);
      setStack((s) => (s[s.length - 1] === id ? s : [...s, id]));
    },
    [stable],
  );
  const stackNow = useRef(stack);
  stackNow.current = stack;
  const closeTop = useCallback(() => {
    const s = stackNow.current;
    const top = s[s.length - 1];
    if (top && !agentsNow.current.find((a) => a.id === top)?.session_id) stable.closeAgent(top);
    setStack(s.slice(0, -1));
  }, [stable]);
  /** the program of the session (T-229): Claude Code, or Codex — its words name it */
  const agent = agentOf(model.session);
  /** agents limited to whole-turn rewind (`AGENT_CAPS.rewind === 'turns'`) restrict right-click to person's messages only */
  const turnsHere = useRef(false);
  turnsHere.current = AGENT_CAPS[agent].rewind === 'turns';
  const fieldModelPicker = useRef<(() => void) | null>(null);
  const openModelPicker = useCallback(() => fieldModelPicker.current?.(), []);
  const openSession = useCallback(
    (sessionId: string, taskId?: string) => {
      const s = getState();
      const hasSession = sessionsById(s.sessions).has(sessionId) || s.away.some((a) => a.session_id === sessionId);
      if (hasSession) {
        void goToSession(sessionId, true);
        return;
      }
      if (taskId) {
        const link = refs(taskId);
        if (link) {
          link.onOpen();
          return;
        }
      }
      void goToSession(sessionId, true);
    },
    [refs],
  );
  const env = useMemo<ChatEnv>(
    () => ({ actions: stable, refs, sessionId: sid, phone, touch, openAgent, openModelPicker, openSession, agent }),
    [stable, refs, sid, phone, touch, openAgent, openModelPicker, openSession, agent],
  );

  const entries = useMemo(() => buildFeed(model.items, model.local), [model.items, model.local]);
  const task = model.session.task;
  const title = useStore((s) => (task ? tasksById(s.tasks).get(task)?.title : undefined));
  const last = model.items[model.items.length - 1];
  const writing = last?.kind === 'text' && !!last.live;
  const live = model.session.state !== 'ended' && model.session.state !== 'crashed';
  /** Claude's question or plan the hook holds for this board's answer: the newest one (the feed shows its top when it
   *  comes; the field answers it) */
  const pending = useMemo((): PendingAsk | null => {
    if (!live) return null;
    // UI2: ignore unresolved questions/plans left behind before the latest `/clear` («Новый разговор»).
    const conv = currentConversation(model.items);
    for (let i = conv.length - 1; i >= 0; i--) {
      const it = conv[i];
      if (it.kind === 'question' && it.ask && !it.answers && !it.declined) return { kind: 'question', ask: it.ask, item: it };
      if (it.kind === 'plan' && it.ask && !it.outcome) return { kind: 'plan', ask: it.ask, item: it };
    }
    return null;
  }, [model.items, live]);
  const waiting = pending?.item.id;

  /** the answer being made to it — the card's options and steps, the field's own words; another ask starts afresh */
  const field = useRef<HTMLTextAreaElement>(null);
  const askId = pending?.ask ?? '';
  const askNow = useRef(askId);
  askNow.current = askId;
  const [draftState, setDraftState] = useState<AskDraft>(() => emptyDraft(askId));
  const draft = draftState.ask === askId ? draftState : emptyDraft(askId);
  const [busy, setBusy] = useState(false);
  const setDraft = useCallback((update: (d: AskDraft) => AskDraft) => setDraftState((d) => update(d.ask === askNow.current ? d : emptyDraft(askNow.current))), []);
  const run = useCallback((p: Promise<boolean>) => {
    setBusy(true);
    return p.finally(() => setBusy(false));
  }, []);
  const focusField = useCallback(() => field.current?.focus(), []);
  /** the field's words, seen by the cards (a flip, not every key) and sent by their buttons as Enter sends them */
  const [words, setWords] = useState(false);
  const fieldSend = useRef<(() => void) | null>(null);
  const fieldStash = useRef<(() => void) | null>(null);
  const fieldDrop = useRef<ChatDropTarget | null>(null);
  const chatRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const sendField = useCallback(() => fieldSend.current?.(), []);
  const answering = useMemo<AskEnv>(
    () => ({ pending, draft, setDraft, busy, run, focusField, words, sendField }),
    [pending, draft, setDraft, busy, run, focusField, words, sendField],
  );
  const quickStates = useMemo(
    () => deriveQuickQuestionStates(model.items, model.local, { canSend: model.canSend, hasPendingAsk: !!pending }),
    [model.items, model.local, model.canSend, pending],
  );

  /**
   * Claude Code starts and the person waits for nothing (T-205): a new chat, a chat gone to another project, another
   * model chosen — the field takes words, the start goes on behind it. A message on its way, the person's last word
   * without an answer, a task's session starting with its first message (`/qed-task`) — the start is that answer's wait.
   */
  const quietStart = model.local.length === 0 && last?.kind !== 'user' && !(task && model.items.length === 0);
  // the conversation is read in a moment almost always: the word that it loads only once it takes longer
  const slow = useLater(model.journal === 'loading', LOADING_WORD_MS);
  const waitingForTask = !!task && !entries.length && model.journal === 'wait' && !showsWork(model.session.state, writing, quietStart);
  const delayed = useLater(waitingForTask, 10_000);
  const empty =
    model.journal === 'loading' ? (
      slow ? (
        <div className="chat-empty">
          <IcSpinner size={14} className="spin" />
          Загружаю разговор…
        </div>
      ) : (
        <div className="chat-empty" aria-hidden="true" />
      )
    ) : model.journal === 'none' ? (
      <div className="chat-empty col">
        <span>Разговор этой сессии не записан — он виден только в терминале</span>
        <button type="button" className="btn sm" onClick={() => stable.openTerminal()}>
          <IcTerminal size={16} />
          Открыть терминал
        </button>
      </div>
    ) : delayed ? (
      <div className="chat-empty" role="status">Жду записи разговора…</div>
    ) : null;

  const top = model.more ? (
    <div className="chat-older">
      {model.loadingOlder ? (
        <span className="chat-older-wait">
          <IcSpinner size={14} className="spin" />
          Загружаю раньше…
        </span>
      ) : (
        <button type="button" className="linklike dim" onClick={() => stable.loadOlder()}>
          Показать раньше
        </button>
      )}
    </div>
  ) : entries.length > 0 ? (
    <StartMarker session={model.session} title={title} />
  ) : null;

  /**
   * The rewind menu on an item of the feed (T-212 right button, T-355 touch double-tap, ui/design/chat-rewind.md):
   * its menu at the pointer or tap, then the rewind's confirmation over the field. Text selected in that entry (to
   * copy), a link, interactive buttons on touch, the agent's layer, a session over — untouched; an entry of several
   * calls — the row under the pointer, the header — the last of them.
   */
  const [ctx, setCtx] = useState<RewindPointAt | null>(null);
  const [rewindAt, setRewindAt] = useState<ChatItem | null>(null);
  const closeCtx = useCallback(() => setCtx(null), []);
  const ctxSeq = useRef(0);
  const ctxOpen = useRef(false);
  ctxOpen.current = !!ctx;
  const liveNow = useRef(live);
  liveNow.current = live;
  const visibleNow = useRef(visible);
  visibleNow.current = visible;
  const entriesNow = useRef(entries);
  entriesNow.current = entries;
  const itemsNow = useRef(model.items);
  itemsNow.current = model.items;

  const findFeedRewind = useCallback((t: Element | null, chatEl: HTMLElement | null, forTouch: boolean): { item: ChatItem; box: HTMLElement } | null => {
    if (!liveNow.current || !visibleNow.current || !t || !chatEl) return null;
    if (!t.closest('.chat-scroll') || t.closest('.chat-layer')) return null;
    if (t.closest(forTouch ? TOUCH_REWIND_SKIP : 'a, input, textarea')) return null;
    if (forTouch) {
      if (ctxOpen.current || document.querySelector('dialog[open]')) return null;
      if ([...document.querySelectorAll('.menu')].some((m) => !m.contains(chatEl))) return null;
    }
    const box = t.closest<HTMLElement>('.ce[data-id]');
    if (!box) return null;
    // text selected in this entry (or anywhere on touch): keep native copying / selection dismissal
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) {
      if (forTouch || sel.containsNode(box, true)) return null;
    }
    const entry = entriesNow.current.find((x) => x.id === box.dataset.id);
    const row = t.closest<HTMLElement>('[data-rw]')?.dataset.rw;
    const item = rewindEntryItem(entry, row, { turns: turnsHere.current, items: itemsNow.current });
    return item ? { item, box } : null;
  }, []);

  const onFeedMenu = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      const t = e.target instanceof Element ? e.target : null;
      // a long press of a finger stays the system's: it selects the text to copy (ui/design/card-menu.md does the same)
      if ((e.nativeEvent as PointerEvent).pointerType === 'touch') return;
      const hit = findFeedRewind(t, chatRef.current, false);
      if (!hit) return;
      e.preventDefault();
      setCtx({ x: e.clientX, y: e.clientY, item: hit.item, el: hit.box, seq: ++ctxSeq.current });
    },
    [findFeedRewind],
  );

  // Touch double-tap on a chat message (T-355): opens RewindPoint without interfering with long-press selection, scrolling or buttons.
  const doubleTapRef = useRef<DoubleTapController<string> | null>(null);
  if (!doubleTapRef.current) doubleTapRef.current = createDoubleTap<string>();
  const tapHitRef = useRef<{ item: ChatItem; box: HTMLElement } | null>(null);
  const detachTapRef = useRef<(() => void) | null>(null);

  const stopTapTracking = useCallback(() => {
    detachTapRef.current?.();
  }, []);

  const ensureTapTracking = useCallback(() => {
    if (detachTapRef.current) return;
    const dt = doubleTapRef.current!;
    const finishIfIdle = () => {
      if (!dt.isActive() && !dt.hasFirst()) {
        tapHitRef.current = null;
        detachTapRef.current?.();
      }
    };
    const cancelAll = () => {
      dt.cancel();
      tapHitRef.current = null;
      detachTapRef.current?.();
    };
    const onMove = (ev: PointerEvent) => {
      if (dt.move(ev)) finishIfIdle();
    };
    const onOtherDown = (ev: PointerEvent) => {
      const box = chatRef.current;
      // while a finger is down any second pointer is multitouch/pinch; between taps any press outside this chat cancels the pair
      if (dt.isActive()) {
        if (dt.otherDown(ev.pointerId)) finishIfIdle();
        return;
      }
      if (dt.hasFirst() && (!box || !(ev.target instanceof Node) || !box.contains(ev.target))) {
        dt.otherDown(ev.pointerId);
        finishIfIdle();
      }
    };
    const onUp = (ev: PointerEvent) => {
      const trigger = dt.up(ev);
      if (trigger) {
        const saved = tapHitRef.current;
        tapHitRef.current = null;
        detachTapRef.current?.();
        const sel = window.getSelection();
        const hasSelection = !!(sel && !sel.isCollapsed && sel.toString().trim());
        if (
          saved &&
          saved.item.id === trigger.target &&
          saved.box.isConnected &&
          liveNow.current &&
          visibleNow.current &&
          !ctxOpen.current &&
          !hasSelection &&
          canRewindTo(saved.item, { turns: turnsHere.current, items: itemsNow.current })
        ) {
          setCtx({ x: trigger.x, y: trigger.y, item: saved.item, el: saved.box, touch: true, seq: ++ctxSeq.current });
        }
        return;
      }
      finishIfIdle();
    };
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim()) cancelAll();
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerdown', onOtherDown, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', cancelAll, true);
    window.addEventListener('scroll', cancelAll, true);
    window.addEventListener('blur', cancelAll);
    document.addEventListener('selectionchange', onSelectionChange);
    detachTapRef.current = () => {
      detachTapRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerdown', onOtherDown, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', cancelAll, true);
      window.removeEventListener('scroll', cancelAll, true);
      window.removeEventListener('blur', cancelAll);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, []);

  useEffect(() => {
    setCtx(null);
    tapHitRef.current = null;
    stopTapTracking();
    doubleTapRef.current?.reset();
  }, [sid, stopTapTracking]);

  useEffect(() => {
    if (!live || !visible) {
      setCtx(null);
      tapHitRef.current = null;
      stopTapTracking();
      doubleTapRef.current?.cancel();
    }
  }, [live, visible, stopTapTracking]);

  useEffect(() => {
    if (ctx && !canRewindTo(ctx.item, { turns: turnsHere.current, items: model.items })) setCtx(null);
  }, [ctx, model.items]);

  useEffect(
    () => () => {
      stopTapTracking();
      doubleTapRef.current?.reset();
    },
    [stopTapTracking],
  );

  const onFeedPointerDownCapture = useCallback(() => {
    doubleTapRef.current?.clearSwallow();
  }, []);

  const onFeedPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const dt = doubleTapRef.current!;
      if (e.pointerType !== 'touch') {
        dt.cancel();
        tapHitRef.current = null;
        stopTapTracking();
        return;
      }
      const hit = findFeedRewind(e.target instanceof Element ? e.target : null, chatRef.current, true);
      const tracked = dt.down(e.nativeEvent, hit ? hit.item.id : null);
      if (!tracked || !hit) {
        tapHitRef.current = null;
        if (!dt.isActive() && !dt.hasFirst()) stopTapTracking();
        return;
      }
      tapHitRef.current = hit;
      ensureTapTracking();
    },
    [findFeedRewind, ensureTapTracking, stopTapTracking],
  );

  const swallowAfterDoubleTap = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
    if (!doubleTapRef.current?.isSwallowing()) return;
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const canRewind = rewindOpen({ state: model.session.state, canSend: model.canSend, pending: !!pending, stopping: model.stopping });

  const onChatKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!visible || e.defaultPrevented) return;
      const n = e.nativeEvent;
      if (!isStashKey({ key: e.key, code: e.code, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey, isComposing: n.isComposing, keyCode: n.keyCode })) return;
      const t = e.target instanceof Element ? e.target : null;
      // an overlay layer or menu inside this chat (ignoring an ancestor `.chat-layer` containing this LiveAgentLayer) keeps its own scope
      const innerLayer = t?.closest('.chat-layer, .menu');
      if (innerLayer && e.currentTarget.contains(innerLayer)) return;
      if (t?.closest('input, textarea, [contenteditable=true]') && !t.closest('.cmp')) return;
      e.preventDefault();
      if (!e.repeat) fieldStash.current?.();
    },
    [visible],
  );

  const layer = stack[stack.length - 1];
  const topAgent = layer ? model.agents.find((a) => a.id === layer) : undefined;
  const statsOpen = useStore((s) => s.statsOpen);
  const voiceSnap = useLiveChatVoice();
  const [voiceReserve, setVoiceReserve] = useState(0);
  const pendingChildJump = useRef<string | null>(null);

  useEffect(
    () =>
      subscribeVoiceLayerJump(sid, (cmd) => {
        if (cmd.kind === 'close-all') {
          pendingChildJump.current = null;
          for (const id of stackNow.current) {
            if (!agentsNow.current.find((a) => a.id === id)?.session_id) stable.closeAgent(id);
          }
          if (stackNow.current.length) setStack([]);
          return;
        }
        const hit = agentsNow.current.find((a) => a.session_id === cmd.childSessionId);
        if (hit) {
          pendingChildJump.current = null;
          openAgent(hit.id);
        } else {
          pendingChildJump.current = cmd.childSessionId;
        }
      }),
    [sid, openAgent, stable],
  );
  useEffect(() => {
    const want = pendingChildJump.current;
    if (!want) return;
    const hit = model.agents.find((a) => a.session_id === want);
    if (hit) {
      pendingChildJump.current = null;
      openAgent(hit.id);
    }
  }, [model.agents, openAgent]);

  // Clear finished away-notice once the user is back on its source chat.
  useEffect(() => {
    if (visible && !layer && !statsOpen) chatVoice.markSessionViewed(sid);
  }, [visible, layer, statsOpen, sid, voiceSnap.notice?.id]);

  const showVoiceOverlay = visible && !layer && !statsOpen;
  useEffect(() => {
    if (!showVoiceOverlay) setVoiceReserve(0);
  }, [showVoiceOverlay]);

  // OS file drag-and-drop into the chat (T-322): covers both the message feed and the composer area, ignores board
  // card/session drags and in-page drags, prevents flicker across descendants, and keeps the browser from navigating
  // away if a file misses the chat.
  const dropDepth = useRef(0);
  const dropTimer = useRef<number | null>(null);
  const dropGen = useRef(0);
  const dropAccepting = useRef(false);
  const [dropState, setDropState] = useState<ChatDropOverlayState>(IDLE_DROP_OVERLAY);
  const clearDropTimer = useCallback(() => {
    if (dropTimer.current !== null) {
      window.clearTimeout(dropTimer.current);
      dropTimer.current = null;
    }
  }, []);
  const commitDropState = useCallback((next: ChatDropOverlayState) => {
    setDropState((prev) => (sameDropOverlayState(prev, next) ? prev : next));
  }, []);
  const resetDrop = useCallback(() => {
    dropDepth.current = 0;
    dropAccepting.current = false;
    dropGen.current += 1;
    clearDropTimer();
    commitDropState(IDLE_DROP_OVERLAY);
  }, [clearDropTimer, commitDropState]);
  useEffect(() => () => clearDropTimer(), [clearDropTimer]);
  useEffect(() => {
    resetDrop();
  }, [sid, visible, layer, resetDrop]);
  useEffect(() => {
    if (!visible) return;
    return retainInternalDragGuard();
  }, [visible]);
  useEffect(() => {
    if (!visible || inLayer) return;
    const guard = (e: globalThis.DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer || isBoardDragActive() || isInternalDragActive() || !hasFilePayload(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'none';
    };
    window.addEventListener('dragover', guard);
    window.addEventListener('drop', guard);
    return () => {
      window.removeEventListener('dragover', guard);
      window.removeEventListener('drop', guard);
    };
  }, [visible, inLayer]);
  useEffect(() => {
    if (dropState.phase !== 'over') return;
    const clear = () => {
      if (dropAccepting.current) return;
      resetDrop();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') resetDrop();
    };
    const onVis = () => {
      if (document.hidden) resetDrop();
    };
    window.addEventListener('dragend', clear, true);
    window.addEventListener('drop', clear);
    window.addEventListener('blur', clear);
    // Native OS drag suppresses pointermove/mousedown while active; the first one after Esc or off-window cancel clears any stuck overlay.
    window.addEventListener('pointermove', clear, true);
    window.addEventListener('mousedown', clear, true);
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('dragend', clear, true);
      window.removeEventListener('drop', clear);
      window.removeEventListener('blur', clear);
      window.removeEventListener('pointermove', clear, true);
      window.removeEventListener('mousedown', clear, true);
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [dropState.phase, resetDrop]);

  const resolveDropTarget = useCallback((): ChatDropTarget => {
    return (
      fieldDrop.current ?? {
        canAccept: false,
        blockedReason: 'Чат сейчас не принимает файлы',
        remaining: 0,
        accept: async () => ({ added: 0, why: '' }),
        refuse: () => {},
      }
    );
  }, []);
  const isChatFileDrag = useCallback(
    (e: DragEvent<HTMLDivElement>): boolean => {
      if (!visible || layer) return false;
      if (isBoardDragActive() || isInternalDragActive()) return false;
      if (!hasFilePayload(e.dataTransfer)) return false;
      const t = e.target instanceof Element ? e.target : null;
      if (t?.closest('dialog[open]')) return false;
      const innerLayer = t?.closest('.chat-layer');
      if (innerLayer && e.currentTarget.contains(innerLayer)) return false;
      return true;
    },
    [visible, layer],
  );
  const isOverComposer = useCallback((clientY: number): boolean => {
    const rect = bottomRef.current?.getBoundingClientRect();
    return !!rect && rect.height > 0 && clientY >= rect.top - 16;
  }, []);

  const onChatDragEnter = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      if (!isChatFileDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      clearDropTimer();
      if (dropDepth.current === 0) {
        dropAccepting.current = false;
        dropGen.current += 1;
      }
      dropDepth.current = nextDragDepth(dropDepth.current, 'enter');
      const target = resolveDropTarget();
      const next = buildDropOverlayState({
        phase: 'over',
        inspection: inspectDragTransfer(e.dataTransfer),
        canAccept: target.canAccept,
        blockedReason: target.blockedReason,
        remaining: target.remaining,
        overComposer: isOverComposer(e.clientY),
      });
      e.dataTransfer.dropEffect = dropEffectForStatus(next.status);
      commitDropState(next);
    },
    [isChatFileDrag, clearDropTimer, resolveDropTarget, isOverComposer, commitDropState],
  );
  const onChatDragOver = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      if (!isChatFileDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      clearDropTimer();
      if (dropDepth.current === 0) dropDepth.current = 1;
      const target = resolveDropTarget();
      const next = buildDropOverlayState({
        phase: 'over',
        inspection: inspectDragTransfer(e.dataTransfer),
        canAccept: target.canAccept,
        blockedReason: target.blockedReason,
        remaining: target.remaining,
        overComposer: isOverComposer(e.clientY),
      });
      e.dataTransfer.dropEffect = dropEffectForStatus(next.status);
      commitDropState(next);
    },
    [isChatFileDrag, clearDropTimer, resolveDropTarget, isOverComposer, commitDropState],
  );
  const onChatDragLeave = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      if (!visible || layer || dropDepth.current === 0) return;
      if (isBoardDragActive() || isInternalDragActive()) return;
      const box = chatRef.current;
      const rel = e.relatedTarget instanceof Node ? e.relatedTarget : null;
      const relatedInside = rel ? !!box?.contains(rel) : null;
      const pointOutside = !rel && box ? isPointOutsideRect(e.clientX, e.clientY, box.getBoundingClientRect()) : false;
      dropDepth.current = nextDragDepth(dropDepth.current, 'leave', relatedInside, pointOutside);
      if (dropDepth.current === 0) commitDropState(IDLE_DROP_OVERLAY);
    },
    [visible, layer, commitDropState],
  );
  const onChatDrop = useCallback(
    async (e: DragEvent<HTMLDivElement>) => {
      if (!isChatFileDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      clearDropTimer();
      dropDepth.current = 0;
      const gen = ++dropGen.current;
      const target = resolveDropTarget();
      if (!target.canAccept) {
        commitDropState(IDLE_DROP_OVERLAY);
        return;
      }
      const { files, directoryCount } = extractDroppedFiles(e.dataTransfer);
      const part = partitionDroppedFiles(files, directoryCount);
      if (part.candidates.length === 0) {
        commitDropState(IDLE_DROP_OVERLAY);
        if (part.why) target.refuse(part.why);
        return;
      }
      dropAccepting.current = true;
      let res: { added: number; addedImages?: number; addedFiles?: number; why: string };
      try {
        res = await target.accept(part.candidates, part.why);
      } finally {
        if (gen === dropGen.current) dropAccepting.current = false;
      }
      if (gen !== dropGen.current || !mounted.current) return;
      if (res.added > 0 && motionMs('--t-slow') > 0) {
        const droppedImages = res.addedImages ?? 0;
        const droppedFiles = res.addedFiles ?? Math.max(0, res.added - droppedImages);
        commitDropState(
          buildDropOverlayState({
            phase: 'dropped',
            inspection: { verdict: 'ready', total: res.added, images: droppedImages, files: droppedFiles, ambiguous: 0, unsupported: 0 },
            canAccept: true,
            remaining: Math.max(0, target.remaining - res.added),
            overComposer: true,
            droppedCount: res.added,
          }),
        );
        dropTimer.current = window.setTimeout(() => {
          dropTimer.current = null;
          commitDropState(IDLE_DROP_OVERLAY);
        }, 320);
      } else {
        commitDropState(IDLE_DROP_OVERLAY);
      }
    },
    [isChatFileDrag, clearDropTimer, resolveDropTarget, commitDropState],
  );

  return (
    <ChatEnvContext.Provider value={env}>
      <SessionStateContext.Provider value={model.session.state}>
        <AskContext.Provider value={answering}>
          <QuickAnswersContext.Provider value={quickStates}>
            <div
            ref={chatRef}
            className={`chat${phone ? ' phone' : ''}${touch ? ' touch' : ''}${dropState.phase !== 'idle' ? ' dropping' : ''}`}
            style={voiceReserve > 0 ? ({ '--reserve': `${voiceReserve}px` } as CSSProperties) : undefined}
            data-session={sid}
            data-drop={dropState.phase !== 'idle' ? dropState.status : undefined}
            onContextMenu={onFeedMenu}
            onPointerDownCapture={onFeedPointerDownCapture}
            onPointerDown={onFeedPointerDown}
            onMouseDownCapture={swallowAfterDoubleTap}
            onClickCapture={swallowAfterDoubleTap}
            onDoubleClickCapture={swallowAfterDoubleTap}
            onKeyDownCapture={onFeedPointerDownCapture}
            onKeyDown={onChatKeyDown}
            onDragEnter={onChatDragEnter}
            onDragOver={onChatDragOver}
            onDragLeave={onChatDragLeave}
            onDrop={(e) => void onChatDrop(e)}
          >
            <WinterDust edges active={visible} />
            <Scroller
              resetKey={sid}
              stickKey={sent}
              focusId={waiting}
              entries={entries}
              agents={model.agents}
              more={model.more}
              loadingOlder={model.loadingOlder}
              onOlder={() => stable.loadOlder()}
              top={top}
              tail={<WorkingLine session={model.session} writing={writing} quietStart={quietStart} />}
              empty={empty}
              overlay={showVoiceOverlay ? <FloatingChatVoice currentSessionId={sid} onReserve={setVoiceReserve} /> : null}
            />
            <Activity mode={visible ? 'visible' : 'hidden'}>
              <div className="chat-bottom" ref={bottomRef}>
                <Composer
                  key={sid}
                  model={model}
                  agents={model.agents}
                  onOpenAgent={openAgent}
                  onSent={onSent}
                  field={field}
                  onWords={setWords}
                  send={fieldSend}
                  stash={fieldStash}
                  dropTarget={fieldDrop}
                  openModelPicker={fieldModelPicker}
                  rewindAt={rewindAt}
                  onRewindAt={setRewindAt}
                  voiceHotkeyActive={visible && !layer}
                  inLayer={inLayer}
                  onLayerBack={onLayerBack}
                />
              </div>
              <ChatDropOverlay state={dropState} />
              {ctx && <RewindPoint key={`${ctx.item.id}:${ctx.x}:${ctx.y}:${ctx.seq ?? 0}`} at={ctx} can={canRewind} onPick={setRewindAt} onClose={closeCtx} />}
              {layer &&
                (topAgent?.session_id ? (
                  <LiveAgentLayer key={layer} sessionId={topAgent.session_id} agent={topAgent} nested={inLayer || stack.length > 1} phone={phone} touch={touch} onBack={closeTop} />
                ) : (
                  <AgentLayer key={layer} id={layer} nested={inLayer || stack.length > 1} agent={topAgent} chat={model.agentChats[layer]} agents={model.agents} onBack={closeTop} focus={!touch} />
                ))}
            </Activity>
            </div>
          </QuickAnswersContext.Provider>
        </AskContext.Provider>
      </SessionStateContext.Provider>
    </ChatEnvContext.Provider>
  );
}
