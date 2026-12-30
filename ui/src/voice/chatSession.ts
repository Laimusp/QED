/**
 * Cross-chat voice dictation controller (T-422, ui/design/voice.md):
 * keeps a single microphone resource and continuous waveform state above ChatView/Composer mount lifecycles so
 * switching chats, tasks, projects, views or opening a phone task card never aborts recording or spawns a second mic.
 *
 * Pure factory (`createChatVoice`) with injected dependencies so every lifecycle transition (fast switching during
 * permission prompt, denial, device loss, chunked dictation, background delivery, error status, session closure and
 * return to source) is deterministically unit-tested in node without a browser.
 */
import { VOICE_MAX_SECONDS, isIdleAsleep, type VoiceChunking, type VoiceStatus } from '@shared/api';
import type { VoiceAskContext, VoiceDeliverOutcome } from '../chat/voiceSend';
import { projectKey, sameRoot } from '../lib/projects';
import { chatTitle } from '../lib/text';
import { sessionById, tasksById, type UiState } from '../store';
import {
  WAVE_TICK_MS,
  createWaveState,
  freezeWave,
  resetWave,
  stepWave,
  type WaveState,
} from './audio';
import {
  NOT_HEARD,
  type ChunkedHandle,
  type OnWords,
  type VoiceChunkProgress,
  type VoiceJobs,
  type VoiceProblem,
  type VoiceThen,
  type WholeTarget,
} from './jobs';
import type { Recording, StartRecordingOptions } from './recorder';

export const CHAT_VOICE_KEY_PREFIX = 'chat:';
export const chatVoiceKey = (sessionId: string): string => `${CHAT_VOICE_KEY_PREFIX}${sessionId}`;

/** Delay before showing «Включаю микрофон…» while starting (keeps fast starts calm; matches T-366). */
export const CHAT_STARTING_DELAY_MS = 150;
/** Default auto-hide delay for success notices (matches approved v3). */
export const NOTICE_OK_MS = 5500;
/** Default auto-hide delay for warning/error notices when away from source. */
export const NOTICE_ERR_MS = 7500;

/** Origin of a chat dictation, pinned from the moment the microphone is requested. */
export interface ChatVoiceSource {
  sessionId: string;
  /** Project root where recording started (null for loose chats without a project). */
  repoRoot: string | null;
  /** Parent session id when recording inside a live child subagent layer (T-274). */
  parentSessionId: string | null;
  /** Fallback human-readable title if the session leaves the store before a notice finishes. */
  label: string;
  /** Question or plan visible in the source chat when dictation started. */
  startAsk: VoiceAskContext | null;
}

export type ChatVoiceNoticeTone = 'busy' | 'ok' | 'warn' | 'err';

export interface ChatVoiceNotice {
  id: number;
  source: ChatVoiceSource;
  tone: ChatVoiceNoticeTone;
  text: string;
  detail?: string;
}

export interface ChatVoiceSnapshot {
  /** Live capture phase for the single shared chat microphone (`idle` | `starting` | `recording`). */
  phase: 'idle' | 'starting' | 'recording';
  /** Active source session while `phase !== 'idle'`. */
  source: ChatVoiceSource | null;
  /** Elapsed whole seconds of the active recording (synchronized across inline bar, floating card and session list). */
  secs: number;
  /** True after CHAT_STARTING_DELAY_MS in `starting` phase. */
  showStartingLabel: boolean;
  /** Live Recording handle while `phase === 'recording'`. */
  rec: Recording | null;
  /** Continuous waveform history shared across inline VoiceBar and floating `.kid-live`. */
  wave: WaveState;
  /** Optional chunked dictation progress for the currently recording session. */
  chunked: VoiceChunkProgress | null;
  /** Compact away-status notice after stopping (or failing) a chat dictation. */
  notice: ChatVoiceNotice | null;
}

export type SourceAvailability = 'ok' | 'stop_to_draft' | 'cancel';

/** Checks whether the recording source session can still accept voice input given the current board store state. */
export function checkSourceAvailability(
  s: Pick<UiState, 'loaded' | 'repo' | 'serverStopped' | 'sessions' | 'away' | 'childSessions' | 'projectDocks'>,
  source: ChatVoiceSource,
): SourceAvailability {
  if (s.serverStopped || !s.repo) return 'cancel';
  if (!s.loaded) return 'ok';
  const info = sessionById(s, source.sessionId) ?? s.away.find((a) => a.session_id === source.sessionId);
  if (info) {
    if (info.state === 'needs_input') return 'stop_to_draft';
    const idleAsleep = !info.parent_session && isIdleAsleep(info);
    if ((info.state === 'ended' || info.state === 'crashed') && !idleAsleep) {
      return 'stop_to_draft';
    }
    return 'ok';
  }
  if (source.repoRoot && !sameRoot(s.repo.root, source.repoRoot)) {
    const saved = s.projectDocks.get(projectKey(source.repoRoot));
    if (saved?.tabs.includes(source.sessionId)) return 'ok';
  }
  if (source.parentSessionId && s.away.some((a) => a.session_id === source.parentSessionId)) {
    return 'ok';
  }
  return 'cancel';
}

/** Concise source title for `.kid-jump` (matches approved v3: task «T-421 · Название» or chat «Чат «…»»). */
export function voiceSourceTitle(
  s: Pick<UiState, 'sessions' | 'childSessions' | 'away' | 'tasks'>,
  source: ChatVoiceSource,
): string {
  const info = sessionById(s, source.sessionId);
  if (info) {
    if (info.parent_session) return info.subagent_desc ? `Субагент «${info.subagent_desc}»` : 'Субагент';
    if (info.task) {
      const title = tasksById(s.tasks).get(info.task)?.title;
      return title ? `${info.task} · ${title}` : info.task;
    }
    return chatTitle(info);
  }
  const away = s.away.find((a) => a.session_id === source.sessionId);
  if (away) {
    if (away.task) return away.title ? `${away.task} · ${away.title}` : away.task;
    return chatTitle(away);
  }
  return source.label;
}

/** Short status label for compact away-notice when a recording or recognition fails. */
export function compactVoiceProblem(problem: VoiceProblem): { tone: 'warn' | 'err'; text: string } {
  if (problem.text === NOT_HEARD) return { tone: 'warn', text: 'Слов не расслышал' };
  if (problem.settings) return { tone: 'err', text: 'Нужна настройка голоса' };
  if (/не дал микрофон/i.test(problem.text)) return { tone: 'err', text: 'Нет доступа к микрофону' };
  if (/не найден/i.test(problem.text)) return { tone: 'err', text: 'Микрофон не найден' };
  if (/отключился/i.test(problem.text)) return { tone: 'err', text: 'Микрофон отключился' };
  if (/занят/i.test(problem.text)) return { tone: 'err', text: 'Микрофон занят' };
  if (/микрофон/i.test(problem.text)) return { tone: 'err', text: 'Микрофон недоступен' };
  return { tone: 'err', text: 'Ошибка распознавания' };
}

export interface ChatVoiceDeps {
  jobs: VoiceJobs;
  startRecording(options?: StartRecordingOptions): Promise<Recording>;
  getVoiceStatus(): VoiceStatus | null;
  voiceReady(v: VoiceStatus): boolean;
  notReadyWords(v: VoiceStatus): string;
  voiceStatus(): Promise<VoiceStatus | null>;
  freshVoiceStatus(): Promise<VoiceStatus | null>;
  fetchFreshVoiceStatus(warm?: boolean): Promise<VoiceStatus | null>;
  warmVoice(): void;
  canAttachChunking(
    fieldChunked: boolean | undefined,
    known: VoiceStatus,
    confirmed: VoiceStatus | null,
    hasPcm: boolean,
  ): confirmed is VoiceStatus & { chunking: VoiceChunking; chunk_target: string };
  onStop?(sessionId: string, then: VoiceThen, ask: VoiceAskContext | null): void;
  deliverAway(source: ChatVoiceSource, words: string, then: VoiceThen): Promise<VoiceDeliverOutcome>;
  beforeStart?(): void;
  toast?(level: 'info' | 'warn' | 'error', message: string): void;
  now?(): number;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  maxSeconds?: number;
  startingDelayMs?: number;
  noticeOkMs?: number;
  noticeErrMs?: number;
}

type LiveState =
  | { kind: 'idle' }
  | { kind: 'starting'; source: ChatVoiceSource; showLabel: boolean }
  | {
      kind: 'recording';
      source: ChatVoiceSource;
      rec: Recording;
      whole: WholeTarget;
      chunkHandle?: ChunkedHandle;
      offPcm?: () => void;
    };

interface TrackedJob {
  token: number;
  source: ChatVoiceSource;
  key: string;
  unsub: () => void;
  delivering: boolean;
}

export type ChatVoiceController = ReturnType<typeof createChatVoice>;

export function createChatVoice(deps: ChatVoiceDeps) {
  const nowFn = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const setInt = deps.setInterval ?? setInterval;
  const clrInt = deps.clearInterval ?? clearInterval;
  const setTo = deps.setTimeout ?? setTimeout;
  const clrTo = deps.clearTimeout ?? clearTimeout;
  const maxSeconds = deps.maxSeconds ?? VOICE_MAX_SECONDS;
  const startingDelayMs = deps.startingDelayMs ?? CHAT_STARTING_DELAY_MS;
  const noticeOkMs = deps.noticeOkMs ?? NOTICE_OK_MS;
  const noticeErrMs = deps.noticeErrMs ?? NOTICE_ERR_MS;

  let live: LiveState = { kind: 'idle' };
  const currentLive = (): LiveState => live;
  let secs = 0;
  let run = 0;
  let opening: AbortController | null = null;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let waveTimer: ReturnType<typeof setInterval> | null = null;
  let startLabelTimer: ReturnType<typeof setTimeout> | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  let lastWaveStepAt = 0;
  let chunkUnsub: (() => void) | null = null;
  let tracked: TrackedJob | null = null;
  let trackSeq = 0;
  let noticeSeq = 0;
  let notice: ChatVoiceNotice | null = null;

  const wave: WaveState = createWaveState();
  const listeners = new Set<() => void>();

  const buildSnapshot = (): ChatVoiceSnapshot => {
    const source = live.kind === 'idle' ? null : live.source;
    const chunked = live.kind === 'recording' ? (deps.jobs.slot(chatVoiceKey(live.source.sessionId)).chunked ?? null) : null;
    return {
      phase: live.kind,
      source,
      secs,
      showStartingLabel: live.kind === 'starting' ? live.showLabel : false,
      rec: live.kind === 'recording' ? live.rec : null,
      wave,
      chunked,
      notice,
    };
  };

  let snapshot: ChatVoiceSnapshot = buildSnapshot();

  const emit = () => {
    snapshot = buildSnapshot();
    for (const fn of [...listeners]) fn();
  };

  const clearTimers = () => {
    if (tickTimer !== null) {
      clrInt(tickTimer);
      tickTimer = null;
    }
    if (waveTimer !== null) {
      clrInt(waveTimer);
      waveTimer = null;
    }
    if (startLabelTimer !== null) {
      clrTo(startLabelTimer);
      startLabelTimer = null;
    }
    chunkUnsub?.();
    chunkUnsub = null;
  };

  const clearNoticeTimer = () => {
    if (noticeTimer !== null) {
      clrTo(noticeTimer);
      noticeTimer = null;
    }
  };

  const clearNotice = (expectedId?: number) => {
    if (expectedId !== undefined && notice?.id !== expectedId) return;
    clearNoticeTimer();
    if (!notice) return;
    notice = null;
    emit();
  };

  const setNotice = (source: ChatVoiceSource, tone: ChatVoiceNoticeTone, text: string, detail?: string, autoHideMs = 0) => {
    clearNoticeTimer();
    const id = ++noticeSeq;
    notice = { id, source, tone, text, ...(detail ? { detail } : {}) };
    if (autoHideMs > 0) {
      noticeTimer = setTo(() => {
        noticeTimer = null;
        clearNotice(id);
      }, autoHideMs);
    }
    emit();
  };

  const stopTracking = () => {
    if (!tracked) return;
    tracked.unsub();
    tracked = null;
  };

  const beginTracking = (source: ChatVoiceSource): { token: number; keep: OnWords } => {
    stopTracking();
    const token = ++trackSeq;
    const key = chatVoiceKey(source.sessionId);
    const unsub = deps.jobs.subscribe(key, () => {
      if (!tracked || tracked.token !== token) return;
      const slot = deps.jobs.slot(key);
      if (slot.busy) {
        if (!tracked.delivering && (notice?.tone !== 'busy' || notice.source.sessionId !== source.sessionId)) {
          setNotice(source, 'busy', 'Распознаю…');
        }
        return;
      }
      if (tracked.delivering) return;
      if (slot.problem) {
        stopTracking();
        if (live.kind !== 'idle') return;
        const compact = compactVoiceProblem(slot.problem);
        setNotice(source, compact.tone, compact.text, slot.problem.text, noticeErrMs);
        return;
      }
      // `jobs.deliverWords` notifies listeners right before invoking `keep()` synchronously in the same turn,
      // so defer the "delivered to mounted field / cancelled" cleanup by one microtask to avoid clobbering `keep()`.
      queueMicrotask(() => {
        if (!tracked || tracked.token !== token || tracked.delivering) return;
        const latest = deps.jobs.slot(key);
        if (latest.busy || latest.problem) return;
        stopTracking();
        if (notice?.source.sessionId === source.sessionId) clearNotice();
      });
    });
    tracked = { token, source, key, unsub, delivering: false };
    setNotice(source, 'busy', 'Распознаю…');

    const keep: OnWords = (words, deliveryThen) => {
      if (tracked && tracked.token === token) {
        tracked.delivering = true;
        if (deliveryThen === 'send') {
          setNotice(source, 'busy', 'Отправляю…');
        }
      }
      void deps.deliverAway(source, words, deliveryThen).then(
        (outcome) => {
          if (tracked && tracked.token === token) stopTracking();
          if (live.kind !== 'idle' || (tracked && tracked.token !== token)) return;
          if (outcome === 'draft') setNotice(source, 'ok', 'Текст в черновике', undefined, noticeOkMs);
          else if (outcome === 'sent') setNotice(source, 'ok', 'Отправлено', undefined, noticeOkMs);
          else if (outcome === 'fallback_draft') setNotice(source, 'warn', 'Сохранено в черновике', undefined, noticeErrMs);
          else if (outcome === 'error') setNotice(source, 'err', 'Не удалось отправить', undefined, noticeErrMs);
          else clearNotice();
        },
        () => {
          if (tracked && tracked.token === token) stopTracking();
          if (live.kind !== 'idle' || (tracked && tracked.token !== token)) return;
          setNotice(source, 'err', 'Не удалось отправить', undefined, noticeErrMs);
        },
      );
    };

    return { token, keep };
  };

  const stepLiveWave = (t = nowFn(), maxSlots = 64): void => {
    if (live.kind !== 'recording') return;
    lastWaveStepAt = t;
    stepWave(wave, t, live.rec.level(), maxSlots, WAVE_TICK_MS);
  };

  const startRecordingLoops = (rec: Recording, key: string) => {
    lastWaveStepAt = nowFn();
    tickTimer = setInt(() => {
      if (live.kind !== 'recording' || live.rec !== rec) return;
      const raw = rec.seconds();
      const whole = Math.max(0, Math.floor(raw));
      if (whole !== secs) {
        secs = whole;
        emit();
      }
      if (raw >= maxSeconds) {
        stop('field');
      }
    }, 250);
    // Fallback wave progression when no Wave canvas is mounted (e.g. during project switches or on views without canvas).
    waveTimer = setInt(() => {
      if (live.kind !== 'recording' || live.rec !== rec) return;
      const t = nowFn();
      if (t - lastWaveStepAt >= WAVE_TICK_MS) {
        stepLiveWave(t);
      }
    }, WAVE_TICK_MS);
    chunkUnsub = deps.jobs.subscribe(key, () => {
      if (live.kind === 'recording' && chatVoiceKey(live.source.sessionId) === key) {
        emit();
      }
    });
  };

  const failStart = (source: ChatVoiceSource, problem: VoiceProblem) => {
    deps.jobs.fail(chatVoiceKey(source.sessionId), problem);
    const compact = compactVoiceProblem(problem);
    setNotice(source, compact.tone, compact.text, problem.text, noticeErrMs);
  };

  const handleDeviceLost = (mine: number) => {
    if (run !== mine || live.kind !== 'recording') return;
    const p = live;
    const hasAudio = p.rec.seconds() >= 0.25 || (p.rec.pcm ? p.rec.pcm.samples() > 0 : false);
    if (hasAudio) {
      deps.toast?.('warn', 'Микрофон отключился — запись остановлена');
      stop('field');
      return;
    }
    run++;
    clearTimers();
    p.offPcm?.();
    p.rec.cancel();
    resetWave(wave);
    secs = 0;
    live = { kind: 'idle' };
    deps.jobs.cancel(chatVoiceKey(p.source.sessionId));
    failStart(p.source, { text: 'Микрофон отключился → проверь подключение и повтори', retry: false, settings: false });
  };

  const start = (source: ChatVoiceSource): boolean => {
    const key = chatVoiceKey(source.sessionId);
    if (live.kind !== 'idle' || deps.jobs.slot(key).busy) return false;
    deps.beforeStart?.();
    deps.jobs.clear(key);
    clearNotice();
    const known = deps.getVoiceStatus();
    if (known && !deps.voiceReady(known) && known.engine !== 'codex') {
      deps.jobs.fail(key, { text: deps.notReadyWords(known), retry: false, settings: true });
      return false;
    }
    if (!known?.voice_target) {
      void deps.fetchFreshVoiceStatus();
      deps.jobs.fail(key, { text: 'Не удалось подтвердить способ распознавания → обнови QED и повтори', retry: false, settings: true });
      return false;
    }

    const whole: WholeTarget = { local: known.engine === 'local', target: known.voice_target };
    const mine = ++run;
    const ac = new AbortController();
    opening = ac;
    secs = 0;
    resetWave(wave);
    live = { kind: 'starting', source, showLabel: false };
    startLabelTimer = setTo(() => {
      startLabelTimer = null;
      if (run === mine && live.kind === 'starting' && !live.showLabel) {
        live = { ...live, showLabel: true };
        emit();
      }
    }, startingDelayMs);
    emit();

    const recPromise = deps.startRecording({
      signal: ac.signal,
      onEnded: () => handleDeviceLost(mine),
    });
    recPromise.catch(() => {});

    const confirmedPromise = deps.fetchFreshVoiceStatus(known.engine === 'codex');
    let confirmed: VoiceStatus | null = null;

    const tryAttachChunking = () => {
      if (run !== mine || live.kind !== 'recording') return;
      if (!live.chunkHandle && live.rec.pcm && deps.canAttachChunking(true, known, confirmed, true)) {
        const chunkHandle = deps.jobs.beginChunked(
          key,
          {
            seconds: confirmed.chunking.seconds,
            pauseSplit: confirmed.chunking.pause_split,
            target: confirmed.chunk_target,
            local: confirmed.engine === 'local',
            archive: Boolean(confirmed.archive?.enabled),
            whole,
            sampleRate: live.rec.pcm.sampleRate,
          },
          (words, then) => {
            void deps.deliverAway(source, words, then);
          },
        );
        const pcm = live.rec.pcm;
        const offPcm = pcm.onData(() => chunkHandle.feed(pcm));
        chunkHandle.feed(pcm);
        live = { ...live, chunkHandle, offPcm };
        emit();
      }
    };

    void (async () => {
      let rec: Recording;
      try {
        rec = await recPromise;
      } catch (e) {
        if (opening === ac) opening = null;
        if (run !== mine || ac.signal.aborted) return;
        clearTimers();
        live = { kind: 'idle' };
        secs = 0;
        failStart(source, { text: (e as Error).message, retry: false, settings: false });
        return;
      }
      if (opening === ac) opening = null;
      if (run !== mine) {
        rec.cancel();
        return;
      }
      if (startLabelTimer !== null) {
        clrTo(startLabelTimer);
        startLabelTimer = null;
      }
      secs = 0;
      live = { kind: 'recording', source, rec, whole };
      startRecordingLoops(rec, key);
      emit();
      tryAttachChunking();
    })();

    void (async () => {
      const confirmedStatus = await confirmedPromise;
      const status = confirmedStatus ?? deps.getVoiceStatus();
      if (run !== mine) return;
      if (status && !deps.voiceReady(status)) {
        ac.abort();
        if (opening === ac) opening = null;
        run++;
        clearTimers();
        const current = currentLive();
        if (current.kind === 'recording') {
          current.offPcm?.();
          current.rec.cancel();
        } else {
          void recPromise.then(
            (r) => r.cancel(),
            () => {},
          );
        }
        resetWave(wave);
        secs = 0;
        live = { kind: 'idle' };
        failStart(source, { text: deps.notReadyWords(status), retry: false, settings: true });
        return;
      }
      confirmed = confirmedStatus;
      tryAttachChunking();
    })();

    return true;
  };

  const stop = (then: VoiceThen, opts?: { ask?: VoiceAskContext | null }): void => {
    if (live.kind !== 'recording') return;
    const p = live;
    run++;
    clearTimers();
    const ask = opts?.ask !== undefined ? opts.ask : p.source.startAsk;
    deps.onStop?.(p.source.sessionId, then, ask);
    p.offPcm?.();
    freezeWave(wave);
    live = { kind: 'idle' };
    secs = 0;
    const { keep } = beginTracking(p.source);
    const key = chatVoiceKey(p.source.sessionId);
    if (p.chunkHandle?.isActive()) p.chunkHandle.finish(p.rec.stop(), then, keep);
    else deps.jobs.begin(key, p.rec.stop(), then, keep, p.whole);
  };

  const cancel = (sessionId?: string): void => {
    if (sessionId && live.kind !== 'idle' && live.source.sessionId !== sessionId) {
      // Cancel only background transcription for that specific session without touching another session's live mic.
      deps.jobs.cancel(chatVoiceKey(sessionId));
      if (tracked?.source.sessionId === sessionId) stopTracking();
      if (notice?.source.sessionId === sessionId) clearNotice();
      return;
    }
    const targetSessionId = live.kind !== 'idle' ? live.source.sessionId : sessionId;
    run++;
    opening?.abort();
    opening = null;
    clearTimers();
    if (live.kind === 'recording') {
      live.offPcm?.();
      live.rec.cancel();
    }
    resetWave(wave);
    secs = 0;
    live = { kind: 'idle' };
    if (targetSessionId) {
      deps.jobs.cancel(chatVoiceKey(targetSessionId));
      if (tracked?.source.sessionId === targetSessionId) stopTracking();
      if (notice?.source.sessionId === targetSessionId) clearNotice();
    }
    emit();
  };

  const retry = (source: ChatVoiceSource, mode: 'retry' | 'whole'): void => {
    if (live.kind !== 'idle' && live.source.sessionId === source.sessionId) return;
    const key = chatVoiceKey(source.sessionId);
    if (deps.jobs.slot(key).busy) return;
    const { keep } = beginTracking(source);
    if (mode === 'whole') deps.jobs.retryWhole(key, keep);
    else deps.jobs.retry(key, keep);
  };

  /** Keeps source session's ask context fresh while user stays in the source chat. */
  const updateSourceAsk = (sessionId: string, ask: VoiceAskContext | null): void => {
    if (live.kind !== 'idle' && live.source.sessionId === sessionId) {
      live.source.startAsk = ask;
    }
  };

  /** Clears a final away-notice once the user opens or returns to its source chat. */
  const markSessionViewed = (sessionId: string): void => {
    if (notice && notice.source.sessionId === sessionId && notice.tone !== 'busy') {
      clearNotice();
    }
  };

  /** Handles source session ending, entering `needs_input`, or disappearing from store state. */
  const syncStore = (
    s: Pick<UiState, 'loaded' | 'repo' | 'serverStopped' | 'sessions' | 'away' | 'childSessions' | 'projectDocks'>,
  ): void => {
    if (live.kind === 'idle') return;
    const avail = checkSourceAvailability(s, live.source);
    if (avail === 'ok') return;
    if (avail === 'stop_to_draft' && live.kind === 'recording') {
      stop('field');
      return;
    }
    cancel();
  };

  /** Immediately releases the microphone when the source session's tab or child session is closed/removed. */
  const onSessionClosed = (sessionId: string): void => {
    if (live.kind !== 'idle' && (live.source.sessionId === sessionId || live.source.parentSessionId === sessionId)) {
      cancel();
    }
    if (tracked && (tracked.source.sessionId === sessionId || tracked.source.parentSessionId === sessionId)) {
      stopTracking();
    }
    if (notice && (notice.source.sessionId === sessionId || notice.source.parentSessionId === sessionId)) {
      clearNotice();
    }
  };

  /** Yields the microphone cleanly when a non-chat field (new task / provider form) starts recording. */
  const yieldToOtherMic = (): void => {
    if (live.kind === 'recording') stop('field');
    else if (live.kind === 'starting') cancel();
  };

  return {
    getSnapshot: (): ChatVoiceSnapshot => snapshot,
    subscribe: (fn: () => void): (() => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    blocksReload: (): boolean => live.kind !== 'idle',
    start,
    stop,
    cancel,
    retry,
    stepLiveWave,
    updateSourceAsk,
    markSessionViewed,
    clearNotice: () => clearNotice(),
    syncStore,
    onSessionClosed,
    yieldToOtherMic,
  };
}
