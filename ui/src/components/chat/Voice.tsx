/**
 * The voice input of the chat field (T-105, T-422, ui/design/voice.md): a microphone at «Отправить»; pressed — the
 * field turns into a bar: × (drop it), the wave of the voice running in from the right, the time, ■ (stop: the words
 * go into the field) and ↑ (stop and send them at once). The server sends the recording to the configured engine and
 * gives the words back; a recording that did not go is kept for «Повторить» until the next one.
 *
 * The field of a new task (T-120) and provider forms keep local component-bound recording (`useVoice`), no ↑.
 * Chat dictation (`useChatVoice`, backed by `voice/chatSession.ts`) lives above session/view/project switches: one
 * microphone keeps recording for the original session while switching chats, tasks, projects, terminals or opening a
 * phone task card, showing a compact floating recorder (`FloatingChatVoice`) and a real-status notice after stop.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { VOICE_MAX_SECONDS, type VoiceChunkLogEvent, type VoiceChunking, type VoiceStatus } from '@shared/api';
import { goToSession, openRepo, showSession } from '../../actions';
import { rest } from '../../api';
import { blockBoardReload } from '../../boardreload';
import { drafts } from '../../chat/store';
import {
  clearVoiceSendAsk,
  handleChatVoiceKeep,
  setVoiceSendAsk,
  type VoiceAskContext,
} from '../../chat/voiceSend';
import { IcArrowUp, IcCheck, IcChevronRight, IcClose, IcMic, IcSpinner, IcStop, IcWarning } from '../../icons2';
import { PHONE_QUERY, matches } from '../../lib/mobile';
import { sameRoot } from '../../lib/projects';
import {
  addToast,
  getState,
  selectTask,
  sessionsById,
  setPickerOpen,
  setSettingsOpen,
  setStatsOpen,
  setTabView,
  subscribe,
  tabDropped,
  tasksById,
  useStore,
} from '../../store';
import {
  WAVE_TICK_MS,
  clock,
  createWaveState,
  freezeWave,
  resetWave,
  stepWave,
  waveBarHeight,
  waveSlotValue,
  type WaveState,
} from '../../voice/audio';
import {
  CHAT_STARTING_DELAY_MS,
  chatVoiceKey,
  createChatVoice,
  voiceSourceTitle,
  type ChatVoiceSnapshot,
  type ChatVoiceSource,
} from '../../voice/chatSession';
import { isVoiceHotkeyCapturing } from '../../voice/hotkey';
import {
  createVoiceJobs,
  type ChunkedHandle,
  type OnWords,
  type VoiceChunkProgress,
  type VoiceProblem,
  type VoiceThen,
  type WholeTarget,
} from '../../voice/jobs';
import { startRecording, toWav, type Recording } from '../../voice/recorder';
import { fetchFreshVoiceStatus, freshVoiceStatus, notReadyWords, voiceReady, voiceStatus, warmVoice } from '../../voice/settings';
import { toBase64 } from '../Shots';

export type { VoiceProblem, VoiceThen } from '../../voice/jobs';
export type { ChatVoiceSnapshot, ChatVoiceSource } from '../../voice/chatSession';

/** Decides which chunking diagnostic events are forwarded to `POST /api/voice/chunk-event` without duplicating server-logged outcomes (T-388, T-411). */
export function shouldForwardVoiceChunkEvent(ev: VoiceChunkLogEvent): boolean {
  return (
    ev.kind === 'tail_skipped' ||
    ev.kind === 'chunk_skipped' ||
    ev.kind === 'empty_chunk' ||
    ev.kind === 'dictation_summary' ||
    (ev.kind === 'auto_fallback_whole' && (ev.outcome === 'started' || ev.outcome === 'cancelled'))
  );
}

const newId = (): string => {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
};

/** The recognitions of every field of the page, by key. */
const jobs = createVoiceJobs({
  cancelLocal: (id) => void rest.cancelLocalVoice(id).catch(() => undefined),
  transcribe: (audio, signal, id, chunk) => rest.transcribe(audio, signal, id, chunk),
  toWav,
  hidden: () => document.hidden,
  onVisibility: (fn) => document.addEventListener('visibilitychange', fn),
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  newId,
  onChunkEvent: (ev) => {
    if (shouldForwardVoiceChunkEvent(ev)) {
      void rest.voiceChunkEvent(ev).catch(() => undefined);
    }
  },
  onArchiveChunked: ({ baseId, target, chunks, audio }) => {
    void rest.saveVoiceArchive(audio, baseId, target, chunks).catch(() => undefined);
  },
});

/** Non-chat microphone cancellers so starting a chat recording never leaves two microphones open simultaneously. */
const otherMicCancels = new Set<() => void>();

/** Confirms server-verified chunked dictation for the pinned engine and AudioWorklet stream (T-359, T-413). */
export function canAttachChunking(
  fieldChunked: boolean | undefined,
  known: VoiceStatus,
  confirmed: VoiceStatus | null,
  hasPcm: boolean,
): confirmed is VoiceStatus & { chunking: VoiceChunking; chunk_target: string } {
  return (
    !!fieldChunked &&
    !!confirmed &&
    confirmed.engine === known.engine &&
    !!known.voice_target &&
    confirmed.voice_target === known.voice_target &&
    voiceReady(confirmed) &&
    !!confirmed.chunking?.enabled &&
    !!confirmed.chunk_target &&
    hasPcm
  );
}

/** Single shared chat dictation controller surviving session, view and project switches (T-422). */
export const chatVoice = createChatVoice({
  jobs,
  startRecording,
  getVoiceStatus: () => getState().voice,
  voiceReady,
  notReadyWords,
  voiceStatus,
  freshVoiceStatus,
  fetchFreshVoiceStatus,
  warmVoice,
  canAttachChunking,
  beforeStart: () => {
    for (const cancel of [...otherMicCancels]) cancel();
  },
  onStop: (sessionId, then, ask) => {
    if (then === 'send') setVoiceSendAsk(sessionId, ask);
    else clearVoiceSendAsk(sessionId);
  },
  deliverAway: (source, words, then) =>
    handleChatVoiceKeep(source.sessionId, words, then, {
      startAsk: source.startAsk,
      startLabel: source.label,
      toBase64,
    }),
  toast: (level, message) => addToast(level, message),
});

blockBoardReload(() => jobs.blocksReload() || chatVoice.blocksReload());
subscribe(() => chatVoice.syncStore(getState()));
drafts.onForget((sessionId) => chatVoice.onSessionClosed(sessionId));

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => chatVoice.cancel());
}

/** Coordinates returning from/to a live child subagent layer inside ChatView when jumping via `.kid-jump`. */
export type VoiceLayerJump = { kind: 'open'; childSessionId: string } | { kind: 'close-all' };
const layerJumpListeners = new Map<string, Set<(cmd: VoiceLayerJump) => void>>();
const pendingLayerJumps = new Map<string, VoiceLayerJump>();

function dispatchLayerJump(parentSessionId: string, cmd: VoiceLayerJump): void {
  const listeners = layerJumpListeners.get(parentSessionId);
  if (listeners && listeners.size > 0) {
    pendingLayerJumps.delete(parentSessionId);
    for (const fn of [...listeners]) fn(cmd);
    return;
  }
  pendingLayerJumps.set(parentSessionId, cmd);
}

export function subscribeVoiceLayerJump(sessionId: string, fn: (cmd: VoiceLayerJump) => void): () => void {
  let set = layerJumpListeners.get(sessionId);
  if (!set) layerJumpListeners.set(sessionId, (set = new Set()));
  set.add(fn);
  const pending = pendingLayerJumps.get(sessionId);
  if (pending) {
    pendingLayerJumps.delete(sessionId);
    fn(pending);
  }
  return () => {
    set.delete(fn);
    if (!set.size && layerJumpListeners.get(sessionId) === set) layerJumpListeners.delete(sessionId);
  };
}

/** Navigates back to the source chat/project/subagent of a live chat recording or away-notice (T-422). */
export async function jumpToVoiceSource(source: ChatVoiceSource): Promise<boolean> {
  const s = getState();
  const select = !matches(PHONE_QUERY) && s.view === 'sessions';
  const targetId = source.parentSessionId ?? source.sessionId;
  if (s.pickerOpen) setPickerOpen(false);
  if (s.statsOpen) setStatsOpen(false);
  setTabView(targetId, 'chat');

  const finishOpen = () => {
    setTabView(targetId, 'chat');
    if (source.parentSessionId) dispatchLayerJump(source.parentSessionId, { kind: 'open', childSessionId: source.sessionId });
    else dispatchLayerJump(targetId, { kind: 'close-all' });
    chatVoice.markSessionViewed(source.sessionId);
  };

  const here = sessionsById(s.sessions).get(targetId);
  if (here && !tabDropped(here)) {
    if (select) {
      if (here.task && tasksById(s.tasks).has(here.task)) selectTask(here.task);
      else selectTask(null);
    }
    showSession(targetId, true);
    finishOpen();
    return true;
  }

  if (s.away.some((a) => a.session_id === targetId)) {
    if (await goToSession(targetId, select)) {
      finishOpen();
      return true;
    }
    return false;
  }

  // Fallback for an idle-asleep session in another project (kept in projectDocks, not listed in `away`).
  if (source.repoRoot && !sameRoot(s.repo?.root, source.repoRoot)) {
    if ((await openRepo(source.repoRoot)) === 'ok') {
      const after = getState();
      const found = sessionsById(after.sessions).get(targetId);
      if (found && !tabDropped(found)) {
        if (select) {
          if (found.task && tasksById(after.tasks).has(found.task)) selectTask(found.task);
          else selectTask(null);
        }
        showSession(targetId, true);
        finishOpen();
        return true;
      }
    }
  }

  addToast('info', 'Эта сессия уже закрыта.');
  chatVoice.onSessionClosed(source.sessionId);
  return false;
}

/** Subscribes a component to the single shared chat dictation snapshot. */
export function useLiveChatVoice(): ChatVoiceSnapshot {
  return useSyncExternalStore(chatVoice.subscribe, chatVoice.getSnapshot, chatVoice.getSnapshot);
}

/** Global Escape listener while any chat dictation is actively capturing (`starting` / `recording`). */
export function useChatVoiceEscape(): void {
  const snap = useLiveChatVoice();
  const active = snap.phase !== 'idle';
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (isVoiceHotkeyCapturing()) return;
      if (document.querySelector('dialog[open]')) return;
      if (getState().pickerOpen) return;
      if (document.querySelector('.menu:not(.chat-layer)')) return;
      e.preventDefault();
      e.stopPropagation();
      chatVoice.cancel();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active]);
}

type Local = { kind: 'idle' } | { kind: 'starting' } | { kind: 'recording'; rec: Recording; whole: WholeTarget; chunkHandle?: ChunkedHandle; offPcm?: () => void };
type Phase = Exclude<Local, { kind: 'recording' }> | { kind: 'recording'; rec: Recording } | { kind: 'busy'; then: VoiceThen };

/** Which field records (non-chat fields: new task input, new task sheet, provider form). */
export interface VoiceField {
  key: string;
  chunked?: boolean;
  onStop?: (then: VoiceThen) => void;
  keep?: OnWords;
}

export interface VoiceInput {
  phase: Phase;
  /** seconds of the recording, ticking while it goes */
  secs: number;
  problem: VoiceProblem | null;
  chunked: VoiceChunkProgress | null;
  /** Optional shared continuous wave state (chat dictation across session switches). */
  wave?: WaveState;
  onStepWave?: (nowMs: number, maxSlots: number) => void;
  /** Optional pre-computed starting label flag so remounting mid-start never restarts the 150 ms delay. */
  showStartingLabel?: boolean;
  start: () => void;
  stop: (then: VoiceThen) => void;
  cancel: () => void;
  retry: () => void;
  retryWhole: () => void;
  dismiss: () => void;
}

export interface ChatVoiceHookOptions {
  sessionId: string;
  repoRoot: string | null;
  parentSessionId: string | null;
  label: string;
  startAsk: VoiceAskContext | null;
  currentAskRef: RefObject<VoiceAskContext | null>;
  onWords: OnWords;
}

export interface ChatVoiceHookResult {
  voice: VoiceInput;
  /** Another chat session currently holds the microphone (`starting` or `recording`). */
  liveElsewhere: boolean;
  liveSource: ChatVoiceSource | null;
  livePhase: 'idle' | 'starting' | 'recording';
  jumpToLive: () => void;
  stopLive: (then: VoiceThen) => void;
  cancelLive: () => void;
}

/** Chat composer hook wired to the shared `chatVoice` resource so switching chats/projects never drops dictation (T-422). */
export function useChatVoice(opts: ChatVoiceHookOptions): ChatVoiceHookResult {
  const { sessionId, repoRoot, parentSessionId, label, startAsk, currentAskRef, onWords } = opts;
  const key = chatVoiceKey(sessionId);
  const snap = useLiveChatVoice();
  const slot = useSyncExternalStore(
    useCallback((fn: () => void) => jobs.subscribe(key, fn), [key]),
    () => jobs.slot(key),
    () => jobs.slot(key),
  );
  const wordsRef = useRef(onWords);
  wordsRef.current = onWords;
  const metaRef = useRef({ sessionId, repoRoot, parentSessionId, label });
  metaRef.current = { sessionId, repoRoot, parentSessionId, label };

  useEffect(() => jobs.attach(key, (w, then) => wordsRef.current(w, then)), [key]);
  useEffect(() => {
    chatVoice.updateSourceAsk(sessionId, startAsk);
  }, [sessionId, startAsk]);

  const isMine = snap.phase !== 'idle' && snap.source?.sessionId === sessionId;
  const liveElsewhere = snap.phase !== 'idle' && snap.source !== null && snap.source.sessionId !== sessionId;

  const phase = useMemo<Phase>(() => {
    if (isMine && snap.phase === 'recording' && snap.rec) return { kind: 'recording', rec: snap.rec };
    if (isMine && snap.phase === 'starting') return { kind: 'starting' };
    if (slot.busy) return { kind: 'busy', then: slot.busy };
    return { kind: 'idle' };
  }, [isMine, snap.phase, snap.rec, slot.busy]);

  // Esc while inline VoiceBar shows «Распознаю…» cancels this session's transcription (live capture Esc is handled globally).
  const busyHere = phase.kind === 'busy';
  useEffect(() => {
    if (!busyHere) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      chatVoice.cancel(sessionId);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [busyHere, sessionId]);

  const buildSource = (): ChatVoiceSource => ({
    sessionId: metaRef.current.sessionId,
    repoRoot: metaRef.current.repoRoot,
    parentSessionId: metaRef.current.parentSessionId,
    label: metaRef.current.label,
    startAsk: currentAskRef.current,
  });

  const start = () => {
    const cur = chatVoice.getSnapshot();
    if (cur.phase !== 'idle' && cur.source && cur.source.sessionId !== sessionId) {
      void jumpToVoiceSource(cur.source);
      return;
    }
    chatVoice.start(buildSource());
  };

  const stop = (then: VoiceThen) => {
    const cur = chatVoice.getSnapshot();
    if (cur.phase === 'recording' && cur.source?.sessionId === sessionId) {
      chatVoice.stop(then, { ask: currentAskRef.current });
    }
  };

  const cancel = () => {
    chatVoice.cancel(sessionId);
  };

  const retry = () => {
    chatVoice.retry(buildSource(), 'retry');
  };

  const retryWhole = () => {
    chatVoice.retry(buildSource(), 'whole');
  };

  const dismiss = () => {
    jobs.clear(key);
    if (chatVoice.getSnapshot().notice?.source.sessionId === sessionId) chatVoice.clearNotice();
  };

  const voice: VoiceInput = {
    phase,
    secs: isMine ? snap.secs : 0,
    problem: slot.problem,
    chunked: slot.chunked ?? null,
    wave: snap.wave,
    onStepWave: chatVoice.stepLiveWave,
    showStartingLabel: isMine ? snap.showStartingLabel : false,
    start,
    stop,
    cancel,
    retry,
    retryWhole,
    dismiss,
  };

  return {
    voice,
    liveElsewhere,
    liveSource: snap.source,
    livePhase: snap.phase,
    jumpToLive: () => {
      const s = chatVoice.getSnapshot().source;
      if (s) void jumpToVoiceSource(s);
    },
    stopLive: (then) => chatVoice.stop(then),
    cancelLive: () => chatVoice.cancel(),
  };
}

/** The microphone's state machine for non-chat fields (`TaskInput`, `NewTask`, `ProvidersSettings`). */
export function useVoice(field: VoiceField, onWords: OnWords): VoiceInput {
  const { key } = field;
  const [local, setLocal] = useState<Local>({ kind: 'idle' });
  const [secs, setSecs] = useState(0);
  const slot = useSyncExternalStore(
    useCallback((fn: () => void) => jobs.subscribe(key, fn), [key]),
    () => jobs.slot(key),
    () => jobs.slot(key),
  );
  const now = useRef<Local>(local);
  const run = useRef(0);
  const opening = useRef<AbortController | null>(null);
  const words = useRef(onWords);
  words.current = onWords;
  const keep = useRef(field.keep);
  keep.current = field.keep;
  const onStopRef = useRef(field.onStop);
  onStopRef.current = field.onStop;
  const go = (p: Local) => {
    now.current = p;
    setLocal(p);
  };

  useEffect(() => jobs.attach(key, (w, then) => words.current(w, then)), [key]);

  const cancel = useCallback(() => {
    run.current++;
    opening.current?.abort();
    opening.current = null;
    const p = now.current;
    if (p.kind === 'recording') {
      p.offPcm?.();
      p.rec.cancel();
    }
    go({ kind: 'idle' });
    jobs.cancel(key);
  }, [key]);

  useEffect(() => {
    if (local.kind === 'idle') return;
    otherMicCancels.add(cancel);
    return () => {
      otherMicCancels.delete(cancel);
    };
  }, [local.kind, cancel]);

  useEffect(
    () => () => {
      run.current++;
      opening.current?.abort();
      opening.current = null;
      const p = now.current;
      const k = keep.current;
      if (p.kind === 'recording') {
        p.offPcm?.();
        if (k) {
          if (p.chunkHandle?.isActive()) p.chunkHandle.finish(p.rec.stop(), 'field', k);
          else jobs.begin(key, p.rec.stop(), 'field', k, p.whole);
        } else {
          p.rec.cancel();
        }
      }
      if (p.kind !== 'idle') go({ kind: 'idle' });
      if (!k) jobs.forget(key);
    },
    [key],
  );

  const notSet = (v: VoiceStatus) => jobs.fail(key, { text: notReadyWords(v), retry: false, settings: true });

  const start = () => {
    if (now.current.kind !== 'idle' || jobs.slot(key).busy) return;
    // Never keep two microphones open: save any active chat dictation into its draft first.
    chatVoice.yieldToOtherMic();
    jobs.clear(key);
    const known = getState().voice;
    if (known && !voiceReady(known) && known.engine !== 'codex') {
      notSet(known);
      return;
    }
    if (!known?.voice_target) {
      void fetchFreshVoiceStatus();
      jobs.fail(key, { text: 'Не удалось подтвердить способ распознавания → обнови QED и повтори', retry: false, settings: true });
      return;
    }
    const whole = { local: known.engine === 'local', target: known.voice_target };
    const mine = ++run.current;
    const ac = new AbortController();
    opening.current = ac;
    go({ kind: 'starting' });
    setSecs(0);
    const rec = startRecording({
      signal: ac.signal,
      onEnded: () => {
        if (run.current !== mine || now.current.kind !== 'recording') return;
        const p = now.current;
        if (p.rec.seconds() >= 0.25) stop('field');
        else {
          cancel();
          jobs.fail(key, { text: 'Микрофон отключился → проверь подключение и повтори', retry: false, settings: false });
        }
      },
    });
    rec.catch(() => {});
    const wantChunkConfirm = !!field.chunked;
    const confirmedPromise = wantChunkConfirm ? fetchFreshVoiceStatus(known.engine === 'codex') : null;
    if (!wantChunkConfirm && known.engine === 'codex') warmVoice();

    let confirmed: VoiceStatus | null = null;
    const tryAttachChunking = () => {
      if (run.current !== mine) return;
      const p = now.current;
      if (
        p.kind === 'recording' &&
        !p.chunkHandle &&
        p.rec.pcm &&
        canAttachChunking(field.chunked, known, confirmed, true)
      ) {
        const chunkHandle = jobs.beginChunked(
          key,
          {
            seconds: confirmed.chunking.seconds,
            pauseSplit: confirmed.chunking.pause_split,
            target: confirmed.chunk_target,
            local: confirmed.engine === 'local',
            archive: Boolean(confirmed.archive?.enabled),
            whole,
            sampleRate: p.rec.pcm.sampleRate,
          },
          keep.current,
        );
        const pcm = p.rec.pcm;
        const offPcm = pcm.onData(() => chunkHandle.feed(pcm));
        chunkHandle.feed(pcm);
        go({ kind: 'recording', rec: p.rec, whole, chunkHandle, offPcm });
      }
    };

    void (async () => {
      let r: Recording;
      try {
        r = await rec;
      } catch (e) {
        if (opening.current === ac) opening.current = null;
        if (run.current !== mine || ac.signal.aborted) return;
        go({ kind: 'idle' });
        jobs.fail(key, { text: (e as Error).message, retry: false, settings: false });
        return;
      }
      if (opening.current === ac) opening.current = null;
      if (run.current !== mine) {
        r.cancel();
        return;
      }
      setSecs(0);
      go({ kind: 'recording', rec: r, whole });
      tryAttachChunking();
    })();

    void (async () => {
      const confirmedStatus = confirmedPromise ? await confirmedPromise : null;
      const status = confirmedPromise
        ? (confirmedStatus ?? getState().voice)
        : known && !voiceReady(known)
          ? await freshVoiceStatus()
          : await voiceStatus();
      if (run.current !== mine) return;
      if (status && !voiceReady(status)) {
        ac.abort();
        if (opening.current === ac) opening.current = null;
        const p = now.current;
        if (p.kind === 'recording') {
          p.offPcm?.();
          p.rec.cancel();
        } else {
          void rec.then(
            (r) => r.cancel(),
            () => {},
          );
        }
        run.current++;
        go({ kind: 'idle' });
        notSet(status);
        return;
      }
      confirmed = confirmedStatus;
      tryAttachChunking();
    })();
  };

  const stop = (then: VoiceThen) => {
    const p = now.current;
    if (p.kind !== 'recording') return;
    run.current++;
    onStopRef.current?.(then);
    p.offPcm?.();
    go({ kind: 'idle' });
    if (p.chunkHandle?.isActive()) p.chunkHandle.finish(p.rec.stop(), then, keep.current);
    else jobs.begin(key, p.rec.stop(), then, keep.current, p.whole);
  };

  const retry = () => {
    if (now.current.kind !== 'idle') return;
    jobs.retry(key, keep.current);
  };

  const retryWhole = () => {
    if (now.current.kind !== 'idle') return;
    jobs.retryWhole(key, keep.current);
  };

  const phase = useMemo<Phase>(() => (local.kind === 'idle' && slot.busy ? { kind: 'busy', then: slot.busy } : local), [local, slot.busy]);

  useEffect(() => {
    if (phase.kind !== 'recording') return;
    const rec = phase.rec;
    const t = setInterval(() => {
      const s = rec.seconds();
      setSecs(s);
      if (s >= VOICE_MAX_SECONDS) stop('field');
    }, 250);
    return () => clearInterval(t);
  }, [phase]);

  const active = phase.kind !== 'idle';
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [active, cancel]);

  return { phase, secs, problem: slot.problem, chunked: slot.chunked ?? null, start, stop, cancel, retry, retryWhole, dismiss: () => jobs.clear(key) };
}

/** The bars of the wave: 3 px wide, 3 px apart, scrolling every 70 ms while the rightmost bar tracks the live peak immediately. */
const BAR = 3;
const GAP = 3;

/**
 * The wave: the newest bar at the right, older ones move left; the room not reached yet is a row of dots. Drawn on a
 * canvas in its CSS `color`; frozen and dimmed once the recording stops. When `sharedWave` is passed (chat dictation),
 * history survives switching between the inline bar and the floating recorder without resetting.
 */
function Wave({
  level,
  live,
  sharedWave,
  onStep,
}: {
  level: (() => number) | null;
  live: boolean;
  sharedWave?: WaveState;
  onStep?: (nowMs: number, maxSlots: number) => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const localWave = useRef<WaveState>(createWaveState());
  const wave = sharedWave ?? localWave.current;
  const ownsState = !sharedWave;

  useEffect(() => {
    const cv = ref.current;
    const g = cv?.getContext('2d');
    if (!cv || !g) return;
    const color = getComputedStyle(cv).color;
    let raf = 0;
    let lastSlots = 0;
    if (live && ownsState) resetWave(wave);
    const draw = (t: number) => {
      const w = cv.clientWidth;
      const h = cv.clientHeight;
      const dpr = window.devicePixelRatio || 1;
      if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
        cv.width = Math.round(w * dpr);
        cv.height = Math.round(h * dpr);
      }
      const n = Math.max(0, Math.floor((w + GAP) / (BAR + GAP)));
      lastSlots = n;
      if (live) {
        if (onStep) onStep(t, Math.max(n, 64));
        else if (level) stepWave(wave, t, level(), n, WAVE_TICK_MS);
      }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      g.fillStyle = color;
      for (let i = 0; i < n; i++) {
        const v = waveSlotValue(wave, i, n);
        const x = w - (n - i) * (BAR + GAP) + GAP;
        if (v === undefined) {
          g.globalAlpha = 0.3;
          g.fillRect(x, h / 2 - 1, BAR, 2);
          continue;
        }
        const bh = waveBarHeight(v, h);
        g.globalAlpha = live ? 0.9 : 0.45;
        g.beginPath();
        if (g.roundRect) g.roundRect(x, (h - bh) / 2, BAR, bh, BAR / 2);
        else g.rect(x, (h - bh) / 2, BAR, bh);
        g.fill();
      }
      if (live) raf = requestAnimationFrame(draw);
    };
    draw(performance.now());
    return () => {
      cancelAnimationFrame(raf);
      if (live && ownsState) freezeWave(wave, lastSlots);
    };
  }, [live, level, wave, ownsState, onStep]);
  return <canvas ref={ref} className="vb-wave" aria-hidden />;
}

/** Delay before showing «Включаю микрофон…» while starting, preventing a text flash on fast (<150 ms) mic starts. */
export const STARTING_LABEL_DELAY_MS = CHAT_STARTING_DELAY_MS;

export function voiceBarLabel(
  phase: VoiceInput['phase'],
  secs: number,
  chunked: VoiceChunkProgress | null,
  showStartingLabel: boolean,
): string {
  if (phase.kind === 'busy') return 'Распознаю…';
  if (phase.kind === 'starting') return showStartingLabel ? 'Включаю микрофон…' : '';
  if (phase.kind === 'recording' && chunked) {
    if (chunked.stoppedEarly) return `накопление · ${clock(secs)}`;
    if (chunked.sent > 0) return `передаю · ${clock(secs)}`;
    return `по частям · ${clock(secs)}`;
  }
  return clock(secs);
}

export function chunkedTooltip(chunked: VoiceChunkProgress | null): string | undefined {
  if (!chunked) return undefined;
  if (chunked.stoppedEarly) return 'Ранняя отправка остановлена — остаток сохраняется до остановки записи';
  if (chunked.local) {
    return chunked.sent > 0
      ? 'Части распознаются на ПК с QED во время записи без отправки в облако'
      : 'Режим по частям включён: части начнут распознаваться на ПК с QED после интервала или паузы';
  }
  return chunked.sent > 0
    ? 'Звук уходит на распознавание во время записи. Отмена не вернёт переданные части'
    : 'Режим по частям включён: звук начнёт уходить после интервала или паузы. Отмена не вернёт переданные части';
}

export interface MicPointerEventLike {
  pointerType: string;
  button: number;
  preventDefault(): void;
}

export interface MicClickEventLike {
  detail?: number;
}

export interface MicPressController {
  onPointerDown(e: MicPointerEventLike, disabled: boolean, onStart: () => void): void;
  onClick(e: MicClickEventLike, disabled: boolean, onStart: () => void): void;
  dispose(): void;
}

/**
 * Starts mouse left-clicks on `pointerdown` (saving ~80–150 ms over `click` while remaining a full WebKit user
 * gesture) and suppresses the paired `click` without swallowing touch, pen, keyboard, or drag-off releases.
 */
export function createMicPressController(
  win: Pick<Window, 'addEventListener' | 'removeEventListener'> | null = typeof window !== 'undefined' ? window : null,
): MicPressController {
  let skipClick = false;
  let clearTimer: ReturnType<typeof setTimeout> | null = null;
  let detachWin: (() => void) | null = null;

  const clearPending = () => {
    if (clearTimer !== null) {
      clearTimeout(clearTimer);
      clearTimer = null;
    }
    detachWin?.();
    detachWin = null;
  };

  const armResetOnPointerEnd = () => {
    clearPending();
    if (!win) return;
    const onEnd = () => {
      detachWin?.();
      detachWin = null;
      clearTimer = setTimeout(() => {
        clearTimer = null;
        skipClick = false;
      }, 0);
    };
    win.addEventListener('pointerup', onEnd, { once: true, capture: true });
    win.addEventListener('pointercancel', onEnd, { once: true, capture: true });
    detachWin = () => {
      win.removeEventListener('pointerup', onEnd, true);
      win.removeEventListener('pointercancel', onEnd, true);
    };
  };

  return {
    onPointerDown(e, disabled, onStart) {
      e.preventDefault();
      if (e.pointerType === 'mouse' && e.button === 0 && !disabled) {
        skipClick = true;
        armResetOnPointerEnd();
        onStart();
        return;
      }
      if (skipClick) {
        skipClick = false;
        clearPending();
      }
    },
    onClick(e, disabled, onStart) {
      if (disabled) return;
      if (skipClick && e.detail !== 0) {
        skipClick = false;
        clearPending();
        return;
      }
      skipClick = false;
      clearPending();
      onStart();
    },
    dispose() {
      skipClick = false;
      clearPending();
    },
  };
}

/**
 * The bar in place of the field while recording or recognizing. `touch` — no focus moves (a phone's keyboard);
 * `send` — ↑ (stop and send at once), the chat's; the field of a new task has ■ alone.
 */
export function VoiceBar({ v, touch, send = true, hotkey = null, className = '' }: { v: VoiceInput; touch: boolean; send?: boolean; hotkey?: string | null; className?: string }) {
  const { phase } = v;
  const busy = phase.kind === 'busy';
  const starting = phase.kind === 'starting';
  const recording = phase.kind === 'recording';
  const [localStartingLabel, setLocalStartingLabel] = useState(false);
  const stopBtn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (v.showStartingLabel !== undefined) return;
    if (!starting) {
      setLocalStartingLabel(false);
      return;
    }
    const timer = setTimeout(() => setLocalStartingLabel(true), STARTING_LABEL_DELAY_MS);
    return () => clearTimeout(timer);
  }, [starting, v.showStartingLabel]);

  const showStartingLabel = v.showStartingLabel ?? localStartingLabel;

  // a computer: Enter or Space on ■ ends the recording into the field
  useLayoutEffect(() => {
    if (recording && !touch) stopBtn.current?.focus();
  }, [recording, touch]);
  return (
    <div className={`cmp-voice${busy ? ' busy' : ''}${className ? ` ${className}` : ''}`} role="group" aria-label="Голосовой ввод">
      <button type="button" className="cmp-btn vb-x" title="Отменить запись (Esc)" aria-label="Отменить запись" onClick={v.cancel}>
        <IcClose size={16} />
      </button>
      <Wave level={recording ? phase.rec.level : null} live={recording} sharedWave={v.wave} onStep={v.onStepWave} />
      <span className="vb-time" aria-live="polite" title={recording ? chunkedTooltip(v.chunked) : undefined}>
        {voiceBarLabel(phase, v.secs, v.chunked, showStartingLabel)}
      </span>
      <button
        ref={stopBtn}
        type="button"
        className="cmp-btn vb-stop"
        title={hotkey ? `Остановить — слова встанут в поле (${hotkey})` : 'Остановить — слова встанут в поле'}
        aria-label="Остановить запись, слова — в поле"
        aria-disabled={!recording}
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => v.stop('field')}
      >
        {busy && phase.then === 'field' ? <IcSpinner size={16} className="spin" /> : <IcStop size={16} />}
      </button>
      {send && (
        <button
          type="button"
          className={`cmp-btn send${!busy || phase.then === 'send' ? ' ready' : ''}`}
          title="Остановить и отправить"
          aria-label="Остановить запись и отправить"
          aria-disabled={!recording}
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => v.stop('send')}
        >
          {busy && phase.then === 'send' ? <IcSpinner size={16} className="spin" /> : <IcArrowUp size={16} />}
        </button>
      )}
    </div>
  );
}

/**
 * Compact floating recorder (`.kid-live`) and post-stop status notice (`.kid-note`) shown when the user leaves the
 * dictating chat for another chat, project, task card, terminal or board (T-422, approved v3).
 */
export function FloatingChatVoice({
  currentSessionId = null,
  onReserve,
  className = '',
}: {
  /** Session id of the currently visible chat composer (hidden when matching source; null for non-chat hosts). */
  currentSessionId?: string | null;
  /** Reports reserved vertical pixels (`height + 12`) to the host chat so the feed never hides behind the overlay. */
  onReserve?: (px: number) => void;
  className?: string;
}) {
  const snap = useLiveChatVoice();
  const boxRef = useRef<HTMLDivElement>(null);
  const reserveRef = useRef(onReserve);
  reserveRef.current = onReserve;

  const activeSource = snap.phase !== 'idle' ? snap.source : null;
  const showLive = activeSource !== null && activeSource.sessionId !== currentSessionId;
  const activeNotice = !showLive && snap.phase === 'idle' ? snap.notice : null;
  const showNotice = activeNotice !== null && activeNotice.source.sessionId !== currentSessionId;
  const shownSource = showLive ? activeSource : showNotice ? activeNotice.source : null;

  const title = useStore((s) => (shownSource ? voiceSourceTitle(s, shownSource) : ''));

  useLayoutEffect(() => {
    const cb = reserveRef.current;
    if (!cb) return;
    if (!showLive && !showNotice) {
      cb(0);
      return;
    }
    const el = boxRef.current;
    if (!el) {
      cb(0);
      return;
    }
    const update = () => {
      const h = el.offsetHeight;
      cb(h > 0 ? h + 12 : 0);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return () => cb(0);
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      ro.disconnect();
      cb(0);
    };
  }, [showLive, showNotice, activeNotice?.id]);

  if (showLive && activeSource) {
    const recording = snap.phase === 'recording';
    const topLabel = recording ? 'Идёт запись' : snap.showStartingLabel ? 'Включаю…' : 'Микрофон';
    const onJump = () => void jumpToVoiceSource(activeSource);
    return (
      <aside
        ref={boxRef}
        className={`kid-live${className ? ` ${className}` : ''}`}
        aria-label={`Запись в ${title}`}
      >
        <div className="kid-top" onClick={onJump}>
          <span className="kid-label" title={recording ? chunkedTooltip(snap.chunked) : undefined}>
            <i className="kid-dot" aria-hidden="true" />
            {topLabel}
          </span>
          <button
            type="button"
            className="kid-jump"
            aria-label={`Перейти в ${title}`}
            title={`Перейти в ${title}`}
            onClick={(e) => {
              e.stopPropagation();
              onJump();
            }}
          >
            <span>{title}</span>
            <IcChevronRight size={16} />
          </button>
        </div>
        <div className="cmp-voice" role="group" aria-label="Голосовой ввод">
          <button
            type="button"
            className="cmp-btn vb-x"
            title="Отменить запись (Esc)"
            aria-label="Отменить запись"
            onClick={() => chatVoice.cancel()}
          >
            <IcClose size={16} />
          </button>
          <Wave
            level={recording && snap.rec ? snap.rec.level : null}
            live={recording}
            sharedWave={snap.wave}
            onStep={chatVoice.stepLiveWave}
          />
          <span className="vb-time">{clock(snap.secs)}</span>
          <button
            type="button"
            className="cmp-btn vb-stop"
            title={`Остановить — слова встанут в черновик «${title}»`}
            aria-label={`Остановить и оставить в черновике ${title}`}
            aria-disabled={!recording}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => chatVoice.stop('field')}
          >
            <IcStop size={16} />
          </button>
          <button
            type="button"
            className="cmp-btn send ready"
            title={`Остановить и отправить в ${title}`}
            aria-label={`Остановить и отправить в ${title}`}
            aria-disabled={!recording}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => chatVoice.stop('send')}
          >
            <IcArrowUp size={16} />
          </button>
        </div>
      </aside>
    );
  }

  if (showNotice && activeNotice) {
    const onJump = () => void jumpToVoiceSource(activeNotice.source);
    const icon =
      activeNotice.tone === 'busy' ? (
        <IcSpinner size={18} className="spin" />
      ) : activeNotice.tone === 'ok' ? (
        <IcCheck size={18} />
      ) : (
        <IcWarning size={18} />
      );
    return (
      <div
        ref={boxRef}
        className={`kid-note${activeNotice.tone !== 'ok' ? ` is-${activeNotice.tone}` : ''}${className ? ` ${className}` : ''}`}
        role="status"
        aria-live="polite"
        title={activeNotice.detail}
      >
        {icon}
        <span>{activeNotice.text}</span>
        <button
          type="button"
          className="kid-jump"
          aria-label={`Перейти в ${title}`}
          title={`Перейти в ${title}`}
          onClick={onJump}
        >
          <span>{title}</span>
          <IcChevronRight size={16} />
        </button>
      </div>
    );
  }

  return null;
}

/** The microphone at «Отправить»: an icon only, no frame and no fill; red dot when another chat is recording. */
export function MicButton({
  onStart,
  disabled = false,
  hotkey = null,
  busy = false,
  title,
  ariaLabel,
  className = '',
}: {
  onStart: () => void;
  disabled?: boolean;
  hotkey?: string | null;
  busy?: boolean;
  title?: string;
  ariaLabel?: string;
  className?: string;
}) {
  const press = useRef<MicPressController | null>(null);
  if (!press.current) press.current = createMicPressController();
  useEffect(() => () => press.current?.dispose(), []);
  const tip = title ?? (hotkey ? `Сказать голосом (${hotkey})` : 'Сказать голосом');
  const label = ariaLabel ?? 'Голосовой ввод';
  return (
    <button
      type="button"
      className={`cmp-btn mic${busy ? ' kid-mic-busy' : ''}${className ? ` ${className}` : ''}`}
      title={tip}
      aria-label={label}
      disabled={disabled}
      onPointerDown={(e) => {
        if (busy) {
          e.preventDefault();
          return;
        }
        press.current?.onPointerDown(e, disabled, onStart);
      }}
      onClick={(e) => {
        if (busy) {
          if (!disabled) onStart();
          return;
        }
        press.current?.onClick(e, disabled, onStart);
      }}
    >
      <IcMic size={18} />
    </button>
  );
}

/** Why the last recording did not turn into words, over the field; what to do — a link at its end. */
export function VoiceWhy({ v, className = '' }: { v: VoiceInput; className?: string }) {
  const p = v.problem;
  if (!p) return null;
  return (
    <div className={`cmp-voice-why${className ? ` ${className}` : ''}`} role="status">
      <span className="vw-text">{p.text}</span>
      {p.retry && (
        <button type="button" className="linklike" onClick={v.retry}>
          Повторить
        </button>
      )}
      {p.retryWhole && (
        <button type="button" className="linklike" onClick={v.retryWhole}>
          Распознать целиком
        </button>
      )}
      {p.settings && (
        <button type="button" className="linklike" onClick={() => setSettingsOpen(true)}>
          Открыть настройки
        </button>
      )}
      <button type="button" className="vw-x" title="Скрыть" aria-label="Скрыть" onClick={v.dismiss}>
        <IcClose size={14} />
      </button>
    </div>
  );
}
