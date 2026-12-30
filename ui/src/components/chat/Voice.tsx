/**
 * The voice input of the chat field (T-105, ui/design/voice.md): a microphone at «Отправить»; pressed — the field turns
 * into a bar: × (drop it), the wave of the voice running in from the right, the time, ■ (stop: the words go into the
 * field) and ↑ (stop and send them at once). The server sends the recording to OpenRouter or, by the login of Codex, to
 * ChatGPT (T-169) and gives the words back; a recording that did not go (no network, the service down) is kept for
 * «Повторить» until the next one.
 * The field of a new task (T-120) takes the same microphone, bar and line: its words go into the title, no ↑.
 * The recognition lives outside the field (T-166, T-343, voice/jobs.ts): the chat's field going away (another session's
 * tab, the other view, another project) leaves it going — `keep(words, then)` puts ■ words into the session's draft and
 * sends ↑ words in the background; the bar is back with the field.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { VOICE_MAX_SECONDS } from '@shared/api';
import { rest } from '../../api';
import { blockBoardReload } from '../../boardreload';
import { IcArrowUp, IcClose, IcMic, IcSpinner, IcStop } from '../../icons2';
import { getState, setSettingsOpen } from '../../store';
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
import { createVoiceJobs, type WholeTarget, type ChunkedHandle, type OnWords, type VoiceChunkProgress, type VoiceProblem, type VoiceThen } from '../../voice/jobs';
import { startRecording, toWav, type Recording } from '../../voice/recorder';
import { fetchFreshVoiceStatus, freshVoiceStatus, notReadyWords, voiceReady, voiceStatus, warmVoice } from '../../voice/settings';
import type { VoiceChunkLogEvent, VoiceChunking, VoiceStatus } from '@shared/api';

export type { VoiceProblem, VoiceThen } from '../../voice/jobs';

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
blockBoardReload(jobs.blocksReload);

type Local = { kind: 'idle' } | { kind: 'starting' } | { kind: 'recording'; rec: Recording; whole: WholeTarget; chunkHandle?: ChunkedHandle; offPcm?: () => void };
type Phase = Exclude<Local, { kind: 'recording' }> | { kind: 'recording'; rec: Recording } | { kind: 'busy'; then: VoiceThen };

/** Which field records. */
export interface VoiceField {
  /** the same key after the field comes back (the chat of a session: `chat:<id>`) finds its recognition going */
  key: string;
  /** Enables optional server-confirmed chunked dictation across ready engines (chat composer only; T-359, T-413). */
  chunked?: boolean;
  /** Called synchronously when stopping (■ or ↑) so callers can snapshot question/plan context at press time. */
  onStop?: (then: VoiceThen) => void;
  /**
   * Where the words go when the field is away: for the chat — into its draft (■) or sent to its session (↑). None — the
   * field going away drops its recording and its recognition (a new task's title, a form: their text goes with them).
   */
  keep?: OnWords;
}

export interface VoiceInput {
  phase: Phase;
  /** seconds of the recording, ticking while it goes */
  secs: number;
  problem: VoiceProblem | null;
  chunked: VoiceChunkProgress | null;
  start: () => void;
  stop: (then: VoiceThen) => void;
  cancel: () => void;
  retry: () => void;
  retryWhole: () => void;
  dismiss: () => void;
}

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

/** The microphone's state machine; `onWords` gets the words of each recording that went while the field is on screen. */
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
  /** bumped by every start and cancel: a microphone that opens for an older one is closed at once */
  const run = useRef(0);
  /** aborts an in-flight microphone startup (getUserMedia, ctx.resume, first-sample wait) on cancel or unmount */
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

  // the words of this key come here while the field is on screen
  useEffect(() => jobs.attach(key, (w, then) => words.current(w, then)), [key]);
  // the field goes: a recording stops and is recognized into the draft (the microphone never stays on without its bar),
  // a recognition goes on; a field without a draft takes both with it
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
      // Reset local phase so `<Activity mode="hidden">` → `'visible'` never resumes with a stopped recorder handle
      if (p.kind !== 'idle') go({ kind: 'idle' });
      if (!k) jobs.forget(key);
    },
    [key],
  );

  const notSet = (v: VoiceStatus) => jobs.fail(key, { text: notReadyWords(v), retry: false, settings: true });

  const start = () => {
    if (now.current.kind !== 'idle' || jobs.slot(key).busy) return;
    jobs.clear(key);
    // the board knows there is no key: say so before asking for the microphone; the login of Codex may have come since
    // the board read it (made in «Второе мнение»), so that one is read again below
    const known = getState().voice;
    if (known && !voiceReady(known) && known.engine !== 'codex') {
      notSet(known);
      return;
    }
    // Never infer the recipient from a later status response, even if it beats getUserMedia.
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
    // the recording starts within the press (a phone lets the sound play only then); the key is asked meanwhile
    const rec = startRecording({ signal: ac.signal });
    rec.catch(() => {});
    // Chat composer fetches fresh server status to confirm optional chunked dictation without delaying the mic.
    // Only Codex warms the remote ChatGPT socket; local stays strictly offline.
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

    // Accept the open recorder immediately so Esc/×/unmount/max-duration timer never wait on a hanging status request.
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
      // Attach chunking if the server confirmation resolved before the microphone finished opening.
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
      // Attach chunking if the microphone finished opening before the server confirmation resolved.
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

  const cancel = () => {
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

  // the time, and the end at VOICE_MAX_SECONDS: the words go into the field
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

  // Esc drops the recording (and does not reach the chat, where it would stop Claude)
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
  }, [active]);

  return { phase, secs, problem: slot.problem, chunked: slot.chunked ?? null, start, stop, cancel, retry, retryWhole, dismiss: () => jobs.clear(key) };
}

/** The bars of the wave: 3 px wide, 3 px apart, scrolling every 70 ms while the rightmost bar tracks the live peak immediately. */
const BAR = 3;
const GAP = 3;

/**
 * The wave: the newest bar at the right, older ones move left; the room not reached yet is a row of dots. Drawn on a
 * canvas in its CSS `color`; frozen and dimmed once the recording stops (OpenRouter listens).
 */
function Wave({ level, live }: { level: (() => number) | null; live: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const wave = useRef<WaveState>(createWaveState());
  useEffect(() => {
    const cv = ref.current;
    const g = cv?.getContext('2d');
    if (!cv || !g) return;
    const color = getComputedStyle(cv).color;
    let raf = 0;
    let lastSlots = 0;
    if (live) resetWave(wave.current);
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
      if (live && level) {
        stepWave(wave.current, t, level(), n, WAVE_TICK_MS);
      }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      g.fillStyle = color;
      for (let i = 0; i < n; i++) {
        const v = waveSlotValue(wave.current, i, n);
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
      if (live) freezeWave(wave.current, lastSlots);
    };
  }, [live, level]);
  return <canvas ref={ref} className="vb-wave" aria-hidden />;
}

/** Delay before showing «Включаю микрофон…» while starting, preventing a text flash on fast (<150 ms) mic starts. */
export const STARTING_LABEL_DELAY_MS = 150;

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
      // Clear in a macrotask so a paired click fired right after pointerup is still suppressed, while a release
      // outside the button (no click event) does not swallow a later keyboard, touch, or mouse click.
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
 * The bar in place of the field while recording or OpenRouter listens. `touch` — no focus moves (a phone's keyboard);
 * `send` — ↑ (stop and send at once), the chat's; the field of a new task has ■ alone.
 */
export function VoiceBar({ v, touch, send = true, hotkey = null, className = '' }: { v: VoiceInput; touch: boolean; send?: boolean; hotkey?: string | null; className?: string }) {
  const { phase } = v;
  const busy = phase.kind === 'busy';
  const starting = phase.kind === 'starting';
  const recording = phase.kind === 'recording';
  const [showStartingLabel, setShowStartingLabel] = useState(false);
  const stopBtn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!starting) {
      setShowStartingLabel(false);
      return;
    }
    const timer = setTimeout(() => setShowStartingLabel(true), STARTING_LABEL_DELAY_MS);
    return () => clearTimeout(timer);
  }, [starting]);

  // a computer: Enter or Space on ■ ends the recording into the field
  useLayoutEffect(() => {
    if (recording && !touch) stopBtn.current?.focus();
  }, [recording, touch]);
  return (
    <div className={`cmp-voice${busy ? ' busy' : ''}${className ? ` ${className}` : ''}`} role="group" aria-label="Голосовой ввод">
      <button type="button" className="cmp-btn vb-x" title="Отменить запись (Esc)" aria-label="Отменить запись" onClick={v.cancel}>
        <IcClose size={16} />
      </button>
      <Wave level={recording ? phase.rec.level : null} live={recording} />
      <span
        className="vb-time"
        aria-live="polite"
        title={
          recording && v.chunked
            ? v.chunked.stoppedEarly
              ? 'Ранняя отправка остановлена — остаток сохраняется до остановки записи'
              : v.chunked.local
                ? v.chunked.sent > 0
                  ? 'Части распознаются на ПК с QED во время записи без отправки в облако'
                  : 'Режим по частям включён: части начнут распознаваться на ПК с QED после интервала или паузы'
                : v.chunked.sent > 0
                  ? 'Звук уходит на распознавание во время записи. Отмена не вернёт переданные части'
                  : 'Режим по частям включён: звук начнёт уходить после интервала или паузы. Отмена не вернёт переданные части'
            : undefined
        }
      >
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

/** The microphone at «Отправить»: an icon only, no frame and no fill (the person asked for it so). */
export function MicButton({ onStart, disabled = false, hotkey = null, className = '' }: { onStart: () => void; disabled?: boolean; hotkey?: string | null; className?: string }) {
  const press = useRef<MicPressController | null>(null);
  if (!press.current) press.current = createMicPressController();
  useEffect(() => () => press.current?.dispose(), []);
  return (
    <button
      type="button"
      className={`cmp-btn mic${className ? ` ${className}` : ''}`}
      title={hotkey ? `Сказать голосом (${hotkey})` : 'Сказать голосом'}
      aria-label="Голосовой ввод"
      disabled={disabled}
      onPointerDown={(e) => press.current?.onPointerDown(e, disabled, onStart)}
      onClick={(e) => press.current?.onClick(e, disabled, onStart)}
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
