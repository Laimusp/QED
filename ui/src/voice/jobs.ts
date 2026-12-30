/**
 * The recognitions of the voice input by field (T-166, T-343, T-359, ui/design/voice.md §«Распознавание в фоне»): a
 * recording stopped by ■ or ↑ — or by its field going away — is a job here, outside the field's component. Switching the
 * session's tab, the chat's view or the project no longer drops it: the words go to the field on screen with the same
 * key (`attach`), or, with none, to `keep(words, then)` (into the chat's draft for ■, or sent in the background for ↑).
 * A field without `keep` (a new task, the provider's form) takes its recognition with it (`forget`): its text goes with
 * it anyway.
 *
 * Optional chunked dictation (T-359, T-413, D-2026-12-23-T356): when confirmed by the server for chat/AudioWorklet
 * across any ready engine (local on PC, OpenRouter, OpenAI-compatible or Codex), chunks cut during speech are
 * dispatched up to VOICE_CHUNK_MAX_INFLIGHT (2) at once with stable per-chunk ids and target fingerprint, assembled
 * strictly in order without deduplication, and delivered once after stop. Local chunks and auto-fallback stay strictly
 * on the local route. Failed chunks retry only missing chunks under their original ids; doubtful empty speech or target
 * changes preserve the full WAV for an explicit whole-recording retry under a brand new id.
 *
 * A hidden page (another browser tab, another app on a phone) does not stop the request — but a phone freezes the page
 * and drops its connections. So once the page is in sight again, a request that went while it was hidden is asked anew
 * with the same id (the server joins the recognition going or answers from its memory, the service hears it once), and
 * a connection broken while the page was hidden is tried again, up to REASK_MAX times, instead of «сервер недоступен».
 *
 * No DOM and no fetch here: the board wires them in (chat/Voice.tsx), the tests pass their own.
 */
import {
  VOICE_CHUNK_MAX_INFLIGHT,
  chunkBaseFromId,
  chunkIdOf,
  type VoiceChunkErrorCode,
  type VoiceChunkLogEvent,
  type VoiceFallbackOutcome,
} from '@shared/api';
import { WAV_HEADER_BYTES, sliceWavBuffer, wavPcm16, wavSampleCount } from './audio';
import { createVoiceChunker, type PcmReader, type VoiceSpeechCheck } from './chunker';

/** Where the words go: into the field (■), or into the field and sent at once (↑). */
export type VoiceThen = 'field' | 'send';

export interface VoiceProblem {
  text: string;
  /** the recording (or failed chunks) is kept: «Повторить» sends it again */
  retry: boolean;
  /** the full original recording is kept: «Распознать целиком» sends it as one non-chunked request under a new id */
  retryWhole?: boolean;
  /** what to do is in the settings: «Открыть настройки» */
  settings: boolean;
}

/** Progress snapshot exposed while a chunked dictation is recording or assembling. */
export interface VoiceChunkProgress {
  sent: number;
  inflight: number;
  done: number;
  stopped: boolean;
  stoppedEarly: boolean;
  /** Present and true when chunks are processed locally on the PC with QED (T-413). */
  local?: boolean;
}

/** What a field shows of its key: the recognition going (where its words go), why the last one gave no words. */
export interface VoiceSlot {
  busy: VoiceThen | null;
  problem: VoiceProblem | null;
  /** Present only while a chunked dictation is active. */
  chunked?: VoiceChunkProgress | null;
}

/** The field on screen takes the words. */
export type OnWords = (words: string, then: VoiceThen) => void;

export interface ChunkedSource extends PcmReader {
  readonly sampleRate: number;
  sliceWav(startSample: number, endSample: number): ArrayBuffer;
}

export type WholeTarget = { local: boolean; target: string };

export interface ChunkedConfig {
  whole?: WholeTarget;
  /** True when chunked recognition stays on the local QED ASR route (T-413). */
  local?: boolean;
  /** True when local voice dictation archiving was enabled at dictation start (T-421). */
  archive?: boolean;
  seconds: number;
  pauseSplit: boolean;
  target: string;
  sampleRate?: number;
}

export interface ChunkedHandle {
  feed(source: ChunkedSource): void;
  finish(fullAudio: Promise<Blob> | Blob, then: VoiceThen, keep?: OnWords): void;
  isActive(): boolean;
}

export interface VoiceJobsDeps {
  cancelLocal?(id: string): void;
  /** the request: a refusal throws an error with the HTTP `status`; a broken connection — status 0 or none */
  transcribe(
    audio: Blob,
    signal: AbortSignal,
    id: string,
    chunk?: { target: string; chunk?: boolean; fallback?: boolean; local?: boolean },
  ): Promise<{ text: string }>;
  /** the recording → WAV (never throws: what it cannot decode goes as it is) */
  toWav(audio: Blob): Promise<Blob>;
  /** the page is hidden now */
  hidden(): boolean;
  /** `fn` on each change of the page's visibility */
  onVisibility(fn: () => void): void;
  wait(ms: number): Promise<void>;
  newId(): string;
  /** Optional clock in ms for post-stop wait diagnostics (defaults to `Date.now`). */
  now?(): number;
  /** Optional privacy-safe chunking diagnostics hook (no speech text or audio; T-388). */
  onChunkEvent?(event: VoiceChunkLogEvent): void;
  /** Optional fire-and-forget commit of full WAV after a completed chunked dictation when archiving is enabled (T-421). */
  onArchiveChunked?(payload: { baseId: string; target: string; chunks: number[]; audio: Blob }): void;
}

/** A connection broken while the page was hidden is tried again this many times… */
export const REASK_MAX = 3;
/** …after this pause times the try (the phone's network wakes up with the page). */
export const REASK_PAUSE_MS = 1000;

export const NOT_HEARD = 'Слов не расслышал → скажи ещё раз, ближе к микрофону';
export const EMPTY_CHUNK_WORDS = 'Часть записи с возможной речью вернулась пустой — текст не отправлен → распознай запись целиком';
export const EMPTY_FALLBACK_WORDS = 'Запись не распозналась даже целиком — текст не отправлен → скажи ещё раз или попробуй целиком';

interface ChunkAcoustics {
  activeMs: number;
  maxRunMs: number;
  peakDb: number;
  thresholdDb: number;
}

interface WholeFallbackMeta {
  target: string;
  local?: boolean;
  triggerChunkIndex: number;
  triggerDurationMs: number;
  triggerBytes: number;
  triggerAcoustics: ChunkAcoustics;
  fullDurationMs: number;
  pauseSplit: boolean;
  chunksSent: number;
  chunksSkipped: number;
  tailSkipped: boolean;
  stoppedAt: number;
}

interface WholeJob {
  whole?: WholeTarget;
  kind: 'whole';
  /** the recording's name for the server: asked again with it, the server does not recognize it twice */
  id: string;
  then: VoiceThen;
  keep: OnWords | undefined;
  /** Present only for the single automatic whole-recording fallback after an empty speech chunk (T-388). */
  fallback?: WholeFallbackMeta;
  /** the request going: aborted by «отмена», or to ask anew once the page is back */
  attempt: AbortController | null;
  /** the page was hidden while this request went: asked anew once it is back */
  hidden: boolean;
  /** the page was hidden since the recording ended: a broken connection is tried again (the phone's network wakes up) */
  away: boolean;
  /** waits for the page to come back before a try */
  shown: (() => void) | null;
}

interface ChunkEntry {
  index: number;
  id: string;
  blob: Blob;
  durationMs: number;
  maySpeak: boolean;
  acoustics: ChunkAcoustics;
  status: 'pending' | 'inflight' | 'done' | 'failed';
  text: string;
  tries: number;
  attempt: AbortController | null;
  hidden: boolean;
  shown: (() => void) | null;
  emptySpeech: boolean;
}

interface ChunkedJob {
  whole?: WholeTarget;
  local: boolean;
  archive: boolean;
  kind: 'chunked';
  /** Attempt generation bumped on halt, abortOthers and retry so stale deferred loops never fire into a new attempt. */
  gen: number;
  baseId: string;
  target: string;
  sampleRate: number;
  pauseSplit: boolean;
  chunker: ReturnType<typeof createVoiceChunker>;
  cursor: number;
  finalSamples: number | null;
  /** Monotonic chronological index across both dispatched and skipped chunks/tails. */
  nextChunkIndex: number;
  skippedChunks: number;
  tailSkipped: boolean;
  stoppedAt: number | null;
  summarySent: boolean;
  then: VoiceThen;
  keep: OnWords | undefined;
  chunks: ChunkEntry[];
  inflight: Set<number>;
  stopped: boolean;
  tailFinalized: boolean;
  cancelled: boolean;
  delivered: boolean;
  away: boolean;
  wasDeferred: boolean;
  /** Stop scheduling new early chunks after a transient chunk error while recording continues. */
  earlyPaused: boolean;
  /** Stop all further chunk sends permanently (target/engine/setting changed, 429, auth 409, empty speech chunk). */
  earlyStopped: boolean;
  /** True when an empty speech chunk queued the single automatic whole-recording fallback (T-388). */
  autoFallbackPending: boolean;
  /** Ensures at most one automatic whole-recording fallback per recording (T-388). */
  autoFallbackDone: boolean;
  autoFallbackTrigger: { chunkIndex: number; durationMs: number; bytes: number; acoustics: ChunkAcoustics } | null;
  stopReason: string;
  stopOutcome: 'error' | 'refused';
  stopRetry: boolean;
  stopRetryWhole: boolean;
  stopSettings: boolean;
  lastFailReason: string;
  fullWav: Blob | null;
  lastSource: ChunkedSource | null;
}

type AnyJob = WholeJob | ChunkedJob;

interface Slot {
  view: VoiceSlot;
  job: AnyJob | null;
  /** the last whole recording that did not go: «Повторить» sends it, with its id */
  kept: { whole?: WholeTarget; audio: Blob; then: VoiceThen; id: string; keep: OnWords | undefined } | null;
  /** the last chunked recording whose failed/pending chunks can be retried under their original ids */
  keptChunked: ChunkedJob | null;
  /** the full WAV preserved from a chunked recording for an explicit «Распознать целиком» under a brand new id */
  keptWhole: { whole?: WholeTarget; audio: Blob; then: VoiceThen; keep: OnWords | undefined } | null;
  /** the fields on screen with this key, the newest last: it takes the words */
  fields: OnWords[];
  listeners: Set<() => void>;
}

const IDLE: VoiceSlot = { busy: null, problem: null };

const sentence = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

function errorCodeOf(e: unknown): VoiceChunkErrorCode | null {
  const raw = (e as { body?: unknown } | null)?.body;
  const code = raw && typeof raw === 'object' ? (raw as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? (code as VoiceChunkErrorCode) : null;
}

function errorStatusOf(e: unknown): number {
  const raw = (e as { status?: unknown } | null)?.status;
  return typeof raw === 'number' ? raw : 0;
}

export type VoiceJobs = ReturnType<typeof createVoiceJobs>;

export function createVoiceJobs(d: VoiceJobsDeps) {
  const slots = new Map<string, Slot>();
  let watching = false;

  const ensureVisibility = () => {
    if (!watching) {
      watching = true;
      d.onVisibility(onVisibility);
    }
  };

  const slotOf = (key: string): Slot => {
    let s = slots.get(key);
    if (!s) {
      s = { view: IDLE, job: null, kept: null, keptChunked: null, keptWhole: null, fields: [], listeners: new Set() };
      slots.set(key, s);
    }
    return s;
  };
  /** nothing to show and nobody looking: the slot goes */
  const tidy = (key: string, s: Slot) => {
    if (!s.job && !s.kept && !s.keptChunked && !s.keptWhole && !s.view.problem && !s.fields.length && !s.listeners.size && slots.get(key) === s) {
      slots.delete(key);
    }
  };
  const chunkProgressOf = (job: AnyJob | null): VoiceChunkProgress | null => {
    if (!job || job.kind !== 'chunked') return null;
    let sent = 0;
    let done = 0;
    for (const c of job.chunks) {
      if (c.status === 'done') {
        done++;
        sent++;
      } else if (c.status === 'inflight' || c.status === 'failed') {
        sent++;
      }
    }
    return {
      sent,
      inflight: job.inflight.size,
      done,
      stopped: job.stopped,
      stoppedEarly: job.earlyStopped || job.earlyPaused,
      ...(job.local ? { local: true } : {}),
    };
  };
  const show = (key: string, s: Slot, problem: VoiceProblem | null) => {
    const busy = s.job ? (s.job.kind === 'whole' ? s.job.then : s.job.stopped ? s.job.then : null) : null;
    const chunked = chunkProgressOf(s.job);
    const prev = s.view.chunked ?? null;
    const sameChunked =
      prev === chunked ||
      (!!prev &&
        !!chunked &&
        prev.sent === chunked.sent &&
        prev.inflight === chunked.inflight &&
        prev.done === chunked.done &&
        prev.stopped === chunked.stopped &&
        prev.stoppedEarly === chunked.stoppedEarly &&
        prev.local === chunked.local);
    if (busy !== s.view.busy || problem !== s.view.problem || !sameChunked) {
      s.view = !busy && !problem && !chunked ? IDLE : chunked ? { busy, problem, chunked } : { busy, problem };
      for (const l of [...s.listeners]) l();
    }
    tidy(key, s);
  };
  const haltWhole = (j: WholeJob) => {
    if (j.whole?.local || j.fallback?.local) d.cancelLocal?.(j.id);
    j.attempt?.abort();
    j.attempt = null;
    const shown = j.shown;
    j.shown = null;
    shown?.();
  };
  const haltChunked = (j: ChunkedJob) => {
    j.gen++;
    j.cancelled = true;
    for (const c of j.chunks) {
      if (j.local && c.status === 'inflight') d.cancelLocal?.(c.id);
      c.attempt?.abort();
      c.attempt = null;
      const shown = c.shown;
      c.shown = null;
      shown?.();
    }
    j.inflight.clear();
  };
  const halt = (j: AnyJob) => {
    if (j.kind === 'whole') haltWhole(j);
    else haltChunked(j);
  };
  const abortChunkInflight = (j: ChunkedJob) => {
    j.gen++;
    for (const c of j.chunks) {
      if (c.status === 'inflight') {
        if (j.local) d.cancelLocal?.(c.id);
        c.attempt?.abort();
        c.attempt = null;
        const shown = c.shown;
        c.shown = null;
        shown?.();
        c.status = 'failed';
      }
    }
    j.inflight.clear();
  };

  const onVisibility = () => {
    const hidden = d.hidden();
    for (const s of slots.values()) {
      const j = s.job;
      if (!j) continue;
      if (j.kind === 'whole') {
        if (hidden) {
          j.hidden = true;
          j.away = true;
          continue;
        }
        if (j.shown) {
          const go = j.shown;
          j.shown = null;
          go();
        } else if (j.attempt && j.hidden) j.attempt.abort();
        continue;
      }
      if (hidden) {
        j.away = true;
        for (const c of j.chunks) {
          if (c.status === 'inflight') c.hidden = true;
        }
        continue;
      }
      for (const c of j.chunks) {
        if (c.status !== 'inflight') continue;
        if (c.shown) {
          const go = c.shown;
          c.shown = null;
          go();
        } else if (c.attempt && c.hidden) {
          c.attempt.abort();
        }
      }
    }
  };

  const deliverWords = (key: string, s: Slot, j: AnyJob, text: string) => {
    s.job = null;
    if (!text) {
      show(key, s, { text: NOT_HEARD, retry: false, settings: false });
      return;
    }
    show(key, s, null);
    const field = s.fields[s.fields.length - 1];
    if (field) field(text, j.then);
    else j.keep?.(text, j.then);
  };

  const emitChunkEvent = (event: VoiceChunkLogEvent) => {
    try {
      d.onChunkEvent?.(event);
    } catch {
      // Diagnostics must never interrupt voice recognition.
    }
  };

  const nowMs = (): number => (d.now ? d.now() : Date.now());
  const clampMs = (ms: number): number => Math.min(600_000, Math.max(0, Math.round(ms)));
  const acousticsOf = (speech: VoiceSpeechCheck): ChunkAcoustics => ({
    activeMs: speech.activeMs,
    maxRunMs: speech.maxRunMs,
    peakDb: Math.round(speech.peakDb),
    thresholdDb: Math.round(speech.thresholdDb),
  });
  const acousticPayload = (a: ChunkAcoustics) => ({
    active_ms: clampMs(a.activeMs),
    max_run_ms: clampMs(a.maxRunMs),
    peak_db: Math.max(-120, Math.min(0, Math.round(a.peakDb))),
    threshold_db: Math.max(-120, Math.min(0, Math.round(a.thresholdDb))),
  });
  const sentChunksCount = (j: ChunkedJob): number => j.chunks.filter((c) => c.status !== 'pending').length;
  const fullDurationOf = (j: ChunkedJob): number => {
    const samples = j.finalSamples ?? j.cursor;
    return clampMs((samples / j.sampleRate) * 1000);
  };
  const emitChunkedSummary = (j: ChunkedJob, outcome: VoiceFallbackOutcome, fallbackUsed = false) => {
    if (j.summarySent || j.stoppedAt === null) return;
    j.summarySent = true;
    emitChunkEvent({
      kind: 'dictation_summary',
      chunk_index: 0,
      duration_ms: fullDurationOf(j),
      ...(j.fullWav ? { bytes: j.fullWav.size } : {}),
      pause_split: j.pauseSplit,
      chunks_sent: sentChunksCount(j),
      chunks_skipped: j.skippedChunks,
      wait_ms: clampMs(nowMs() - j.stoppedAt),
      tail_skipped: j.tailSkipped,
      fallback_used: fallbackUsed,
      outcome,
    });
  };
  const emitFallbackSummary = (fb: WholeFallbackMeta, outcome: VoiceFallbackOutcome, fullBytes?: number) => {
    emitChunkEvent({
      kind: 'dictation_summary',
      chunk_index: 0,
      duration_ms: clampMs(fb.fullDurationMs),
      ...(fullBytes !== undefined ? { bytes: fullBytes } : {}),
      pause_split: fb.pauseSplit,
      chunks_sent: fb.chunksSent,
      chunks_skipped: fb.chunksSkipped,
      wait_ms: clampMs(nowMs() - fb.stoppedAt),
      tail_skipped: fb.tailSkipped,
      fallback_used: true,
      outcome,
    });
  };

  const runWhole = async (key: string, s: Slot, j: WholeJob, audio: Promise<Blob> | Blob) => {
    let body: Blob;
    try {
      const raw = await audio;
      if (s.job !== j) return;
      body = raw.type === 'audio/wav' ? raw : await d.toWav(raw);
    } catch (e) {
      if (s.job !== j) return;
      s.job = null;
      show(key, s, { text: (e as Error).message, retry: false, settings: false });
      return;
    }
    if (s.job !== j) return;
    s.kept = { whole: j.whole, audio: body, then: j.then, id: j.id, keep: j.keep };
    const fb = j.fallback;
    let tries = 0;
    for (;;) {
      const attempt = new AbortController();
      j.attempt = attempt;
      j.hidden = d.hidden();
      try {
        const { text } = await d.transcribe(
          body,
          attempt.signal,
          j.id,
          fb ? { target: fb.target, fallback: true, ...(fb.local ? { local: true } : {}) } : j.whole,
        );
        if (s.job !== j) return;
        s.kept = null;
        const trimmed = text.trim();
        if (fb) {
          const outcome: VoiceFallbackOutcome = trimmed ? 'ok' : 'empty';
          emitChunkEvent({
            kind: 'auto_fallback_whole',
            chunk_index: fb.triggerChunkIndex,
            duration_ms: fb.triggerDurationMs,
            bytes: fb.triggerBytes,
            full_duration_ms: fb.fullDurationMs,
            full_bytes: body.size,
            pause_split: fb.pauseSplit,
            outcome,
            ...acousticPayload(fb.triggerAcoustics),
          });
          emitFallbackSummary(fb, outcome, body.size);
          if (!trimmed) {
            s.keptWhole = { whole: j.whole, audio: body, then: j.then, keep: j.keep };
            s.job = null;
            show(key, s, { text: EMPTY_FALLBACK_WORDS, retry: false, retryWhole: true, settings: false });
            return;
          }
        }
        deliverWords(key, s, j, trimmed);
        return;
      } catch (e) {
        if (s.job !== j) return;
        j.attempt = null;
        // the page came back while the request went: asked anew, the server answers the same id once
        if (attempt.signal.aborted) continue;
        const status = errorStatusOf(e);
        const code = errorCodeOf(e);
        if (status === 0 && (j.away || d.hidden()) && tries < REASK_MAX) {
          tries++;
          if (d.hidden()) await new Promise<void>((r) => (j.shown = r));
          if (s.job !== j) return;
          await d.wait(REASK_PAUSE_MS * tries);
          if (s.job !== j) return;
          continue;
        }
        const targetRefused =
          !!fb &&
          (code === 'chunk_disabled' || code === 'chunk_engine_changed' || code === 'chunk_target_changed' || code === 'chunk_proxy_error');
        if (fb) {
          const outcome: VoiceFallbackOutcome = targetRefused ? 'refused' : 'error';
          emitChunkEvent({
            kind: 'auto_fallback_whole',
            chunk_index: fb.triggerChunkIndex,
            duration_ms: fb.triggerDurationMs,
            bytes: fb.triggerBytes,
            full_duration_ms: fb.fullDurationMs,
            full_bytes: body.size,
            pause_split: fb.pauseSplit,
            outcome,
            status,
            ...(code ? { code } : {}),
            ...acousticPayload(fb.triggerAcoustics),
          });
          emitFallbackSummary(fb, outcome, body.size);
        }
        s.job = null;
        if (targetRefused) {
          // Settings, engine, account or route changed before fallback went out: require explicit user «Распознать целиком».
          s.kept = null;
          s.keptWhole = { whole: j.whole, audio: body, then: j.then, keep: j.keep };
          show(key, s, { text: sentence((e as Error).message), retry: false, retryWhole: true, settings: false });
          return;
        }
        // 409 — no key or it is refused: the settings; 413/415 — this recording will not go however often it is sent
        show(key, s, { text: sentence((e as Error).message), retry: !!j.whole?.local || (status !== 409 && status !== 413 && status !== 415), settings: status === 409 });
        return;
      }
    }
  };

  const enqueueChunk = (j: ChunkedJob, wav: ArrayBuffer, speech: VoiceSpeechCheck) => {
    const index = j.nextChunkIndex++;
    j.chunks.push({
      index,
      id: chunkIdOf(j.baseId, index),
      blob: new Blob([wav], { type: 'audio/wav' }),
      durationMs: speech.durationMs,
      maySpeak: speech.hasSpeech,
      acoustics: acousticsOf(speech),
      status: 'pending',
      text: '',
      tries: 0,
      attempt: null,
      hidden: false,
      shown: null,
      emptySpeech: false,
    });
  };

  const skipIntermediateChunk = (j: ChunkedJob, startSample: number, endSample: number, speech: VoiceSpeechCheck) => {
    const index = j.nextChunkIndex++;
    j.skippedChunks++;
    emitChunkEvent({
      kind: 'chunk_skipped',
      chunk_index: index,
      duration_ms: speech.durationMs,
      bytes: WAV_HEADER_BYTES + Math.max(0, endSample - startSample) * 2,
      pause_split: j.pauseSplit,
      reason: speech.reason ?? 'noise',
      ...acousticPayload(acousticsOf(speech)),
    });
  };

  const stopChunkedEarly = (
    j: ChunkedJob,
    reason: string,
    opts: { retry: boolean; retryWhole: boolean; settings: boolean; abortOthers?: boolean; outcome?: 'error' | 'refused' },
  ) => {
    if (!j.earlyStopped) {
      j.earlyStopped = true;
      j.stopReason = reason;
      j.stopOutcome = opts.outcome ?? 'error';
      j.stopRetry = opts.retry;
      j.stopRetryWhole = opts.retryWhole;
      j.stopSettings = opts.settings;
    }
    // Wake any chunk waiting on visibility so deferred retries never fire after early transmission was stopped.
    for (const c of j.chunks) {
      if (c.shown) {
        const go = c.shown;
        c.shown = null;
        go();
      }
    }
    if (opts.abortOthers) abortChunkInflight(j);
  };

  const maybeSettleChunked = (key: string, s: Slot, j: ChunkedJob) => {
    if (s.job !== j || j.cancelled || !j.stopped || !j.tailFinalized || j.delivered) return;
    if (j.inflight.size > 0) {
      show(key, s, null);
      return;
    }
    if (j.earlyStopped) {
      if (j.autoFallbackPending && !j.autoFallbackDone && j.fullWav) {
        j.autoFallbackDone = true;
        j.autoFallbackPending = false;
        j.summarySent = true;
        const trig = j.autoFallbackTrigger ?? {
          chunkIndex: 0,
          durationMs: 0,
          bytes: 0,
          acoustics: { activeMs: 0, maxRunMs: 0, peakDb: -90, thresholdDb: -50 },
        };
        const fullDurationMs = j.finalSamples !== null ? Math.max(0, Math.round((j.finalSamples / j.sampleRate) * 1000)) : 0;
        const stoppedAt = j.stoppedAt ?? nowMs();
        emitChunkEvent({
          kind: 'auto_fallback_whole',
          chunk_index: trig.chunkIndex,
          duration_ms: trig.durationMs,
          bytes: trig.bytes,
          full_duration_ms: fullDurationMs,
          full_bytes: j.fullWav.size,
          pause_split: j.pauseSplit,
          outcome: 'started',
          ...acousticPayload(trig.acoustics),
        });
        goWhole(key, s, j.fullWav, j.then, d.newId(), j.keep, {
          target: j.target,
          ...(j.local ? { local: true } : {}),
          triggerChunkIndex: trig.chunkIndex,
          triggerDurationMs: trig.durationMs,
          triggerBytes: trig.bytes,
          triggerAcoustics: trig.acoustics,
          fullDurationMs,
          pauseSplit: j.pauseSplit,
          chunksSent: sentChunksCount(j),
          chunksSkipped: j.skippedChunks,
          tailSkipped: j.tailSkipped,
          stoppedAt,
        }, j.whole);
        return;
      }
      // Always keep full WAV for explicit «Распознать целиком» even when a single chunk returned empty speech.
      emitChunkedSummary(j, j.stopOutcome, j.autoFallbackDone);
      s.keptWhole = j.fullWav ? { whole: j.whole, audio: j.fullWav, then: j.then, keep: j.keep } : null;
      s.keptChunked = j.stopRetry ? j : null;
      s.job = null;
      show(key, s, {
        text: j.stopReason,
        retry: j.stopRetry,
        ...(j.stopRetryWhole && j.fullWav ? { retryWhole: true } : {}),
        settings: j.stopSettings,
      });
      return;
    }
    const failed = j.chunks.find((c) => c.status === 'failed');
    if (failed) {
      emitChunkedSummary(j, 'error', j.autoFallbackDone);
      s.keptChunked = j;
      s.keptWhole = j.fullWav ? { whole: j.whole, audio: j.fullWav, then: j.then, keep: j.keep } : null;
      s.job = null;
      show(key, s, {
        text: j.lastFailReason || 'Часть записи не распозналась → повтори или распознай целиком',
        retry: true,
        ...(j.fullWav ? { retryWhole: true } : {}),
        settings: false,
      });
      return;
    }
    if (j.chunks.length === 0) {
      emitChunkedSummary(j, 'empty', false);
      s.keptChunked = null;
      s.keptWhole = null;
      s.job = null;
      show(key, s, { text: NOT_HEARD, retry: false, settings: false });
      return;
    }
    // Never deliver unless the entire recorded PCM range has been partitioned and completed.
    if (j.finalSamples === null || j.cursor < j.finalSamples) {
      emitChunkedSummary(j, 'error', false);
      s.keptChunked = null;
      s.keptWhole = j.fullWav ? { whole: j.whole, audio: j.fullWav, then: j.then, keep: j.keep } : null;
      s.job = null;
      show(key, s, {
        text: 'Часть записи не вошла в распознавание — текст не отправлен → распознай запись целиком',
        retry: false,
        ...(j.fullWav ? { retryWhole: true } : {}),
        settings: false,
      });
      return;
    }
    if (!j.chunks.every((c) => c.status === 'done')) return;
    j.delivered = true;
    const assembled = j.chunks
      .map((c) => c.text)
      .filter(Boolean)
      .join(' ');
    emitChunkedSummary(j, assembled ? 'ok' : 'empty', false);
    const fullWav = j.fullWav;
    const chunkBase = j.chunks.length > 0 ? (chunkBaseFromId(j.chunks[0].id) ?? j.baseId) : j.baseId;
    const chunkIndices = j.chunks.map((c) => c.index).sort((a, b) => a - b);
    s.keptChunked = null;
    s.keptWhole = null;
    deliverWords(key, s, j, assembled);
    if (j.archive && assembled && fullWav && chunkIndices.length > 0) {
      try {
        d.onArchiveChunked?.({ baseId: chunkBase, target: j.target, chunks: chunkIndices, audio: fullWav });
      } catch {
        // Archiving must never interrupt voice delivery.
      }
    }
  };

  const scheduleFromSource = (j: ChunkedJob, source: ChunkedSource) => {
    if (j.cancelled || j.stopped) return;
    if (j.autoFallbackPending) {
      j.chunker.analyze(source);
      return;
    }
    const freeSlots = VOICE_CHUNK_MAX_INFLIGHT - j.inflight.size;
    // Pause mode waits for a free slot (or stops cutting when early sending paused/stopped) so it can pick the latest pause.
    // Strict mode always keeps partitioning fixed intervals into pending chunks without triggering extra network sends.
    if (j.pauseSplit && (j.earlyStopped || j.earlyPaused || freeSlots <= 0)) {
      j.chunker.analyze(source);
      j.wasDeferred = true;
      return;
    }
    const cuts = j.chunker.nextCuts(source, j.cursor, freeSlots, j.pauseSplit ? j.wasDeferred : false);
    if (j.pauseSplit) j.wasDeferred = false;
    for (const endSample of cuts) {
      if (endSample <= j.cursor) continue;
      const start = j.cursor;
      const speech = j.chunker.analyzeSpeech(start, endSample);
      j.cursor = endSample;
      if (!speech.hasSpeech) {
        skipIntermediateChunk(j, start, endSample, speech);
        continue;
      }
      const wav = source.sliceWav(start, endSample);
      enqueueChunk(j, wav, speech);
    }
  };

  const runChunk = async (key: string, s: Slot, j: ChunkedJob, chunk: ChunkEntry, gen: number) => {
    const stale = () => s.job !== j || j.cancelled || j.gen !== gen;
    for (;;) {
      if (stale() || j.earlyStopped || j.earlyPaused) {
        if (!stale()) {
          j.inflight.delete(chunk.index);
          chunk.status = 'failed';
          maybeSettleChunked(key, s, j);
        }
        return;
      }
      const attempt = new AbortController();
      chunk.attempt = attempt;
      chunk.hidden = d.hidden();
      try {
        const { text } = await d.transcribe(
          chunk.blob,
          attempt.signal,
          chunk.id,
          j.local ? { target: j.target, chunk: true, local: true } : { target: j.target },
        );
        if (stale()) return;
        chunk.attempt = null;
        j.inflight.delete(chunk.index);
        const trimmed = text.trim();
        if (!trimmed) {
          emitChunkEvent({
            kind: 'empty_chunk',
            chunk_index: chunk.index,
            duration_ms: chunk.durationMs,
            bytes: chunk.blob.size,
            pause_split: j.pauseSplit,
            may_speak: chunk.maySpeak,
            ...acousticPayload(chunk.acoustics),
          });
          if (chunk.maySpeak) {
            chunk.status = 'failed';
            chunk.emptySpeech = true;
            const canAutoFallback = !j.earlyStopped && !j.autoFallbackDone;
            if (canAutoFallback) {
              j.autoFallbackPending = true;
              j.autoFallbackTrigger = {
                chunkIndex: chunk.index,
                durationMs: chunk.durationMs,
                bytes: chunk.blob.size,
                acoustics: chunk.acoustics,
              };
            }
            stopChunkedEarly(j, EMPTY_CHUNK_WORDS, {
              retry: false,
              retryWhole: true,
              settings: false,
              abortOthers: canAutoFallback,
              outcome: 'error',
            });
            show(key, s, null);
            maybeSettleChunked(key, s, j);
            return;
          }
        }
        chunk.status = 'done';
        chunk.text = trimmed;
        if (!j.earlyStopped && !j.earlyPaused) {
          if (j.lastSource && !j.stopped) scheduleFromSource(j, j.lastSource);
          dispatchChunked(key, s, j);
        }
        show(key, s, null);
        maybeSettleChunked(key, s, j);
        return;
      } catch (e) {
        if (stale()) return;
        chunk.attempt = null;
        // Page came back while request went, or cancelled by stopChunkedEarly: re-ask with same chunk id only if still active.
        if (attempt.signal.aborted) {
          if (j.earlyStopped || j.earlyPaused) {
            j.inflight.delete(chunk.index);
            chunk.status = 'failed';
            maybeSettleChunked(key, s, j);
            return;
          }
          continue;
        }
        const status = errorStatusOf(e);
        const code = errorCodeOf(e);
        if (status === 0 && !j.earlyStopped && !j.earlyPaused && (j.away || d.hidden()) && chunk.tries < REASK_MAX) {
          chunk.tries++;
          if (d.hidden()) await new Promise<void>((r) => (chunk.shown = r));
          if (stale()) return;
          if (j.earlyStopped || j.earlyPaused) {
            j.inflight.delete(chunk.index);
            chunk.status = 'failed';
            maybeSettleChunked(key, s, j);
            return;
          }
          await d.wait(REASK_PAUSE_MS * chunk.tries);
          if (stale()) return;
          if (j.earlyStopped || j.earlyPaused) {
            j.inflight.delete(chunk.index);
            chunk.status = 'failed';
            maybeSettleChunked(key, s, j);
            return;
          }
          continue;
        }
        j.inflight.delete(chunk.index);
        chunk.status = 'failed';
        const reason = sentence((e as Error).message);
        if (code === 'chunk_disabled' || code === 'chunk_engine_changed' || code === 'chunk_target_changed' || code === 'chunk_proxy_error') {
          j.autoFallbackPending = false;
          stopChunkedEarly(j, reason, { retry: false, retryWhole: true, settings: false, abortOthers: true, outcome: 'refused' });
        } else if (status === 429 || code === 'chunk_rate_limited') {
          j.autoFallbackPending = false;
          stopChunkedEarly(j, reason, { retry: true, retryWhole: true, settings: false, outcome: 'error' });
        } else if (status === 409) {
          j.autoFallbackPending = false;
          stopChunkedEarly(j, reason, { retry: true, retryWhole: false, settings: true, abortOthers: true, outcome: 'refused' });
        } else {
          j.earlyPaused = true;
          j.lastFailReason = reason;
        }
        show(key, s, null);
        maybeSettleChunked(key, s, j);
        return;
      }
    }
  };

  const dispatchChunked = (key: string, s: Slot, j: ChunkedJob) => {
    if (s.job !== j || j.cancelled || j.earlyStopped || j.earlyPaused) return;
    for (const chunk of j.chunks) {
      if (j.inflight.size >= VOICE_CHUNK_MAX_INFLIGHT) break;
      if (chunk.status !== 'pending') continue;
      chunk.status = 'inflight';
      j.inflight.add(chunk.index);
      show(key, s, null);
      void runChunk(key, s, j, chunk, j.gen);
    }
  };

  const goWhole = (
    key: string,
    s: Slot,
    audio: Promise<Blob> | Blob,
    then: VoiceThen,
    id: string,
    keep: OnWords | undefined,
    fallback?: WholeFallbackMeta,
    whole?: WholeTarget,
  ) => {
    if (s.job) halt(s.job);
    const j: WholeJob = { kind: 'whole', id, then, keep, whole, ...(fallback ? { fallback } : {}), attempt: null, hidden: d.hidden(), away: d.hidden(), shown: null };
    s.job = j;
    ensureVisibility();
    show(key, s, null);
    void runWhole(key, s, j, audio);
  };

  return {
    blocksReload(): boolean {
      return [...slots.values()].some(
        (slot) =>
          slot.job !== null ||
          !!(slot.kept && slot.view.problem?.retry) ||
          !!(slot.keptChunked && slot.view.problem?.retry) ||
          !!(slot.keptWhole && slot.view.problem?.retryWhole),
      );
    },
    /** What the field with this key shows; the same object until it changes. */
    slot(key: string): VoiceSlot {
      return slots.get(key)?.view ?? IDLE;
    },
    subscribe(key: string, fn: () => void): () => void {
      const s = slotOf(key);
      s.listeners.add(fn);
      return () => {
        s.listeners.delete(fn);
        tidy(key, s);
      };
    },
    /** The field is on screen: the words of its key come to it, not to `keep`. */
    attach(key: string, field: OnWords): () => void {
      const s = slotOf(key);
      s.fields.push(field);
      return () => {
        const i = s.fields.lastIndexOf(field);
        if (i >= 0) s.fields.splice(i, 1);
        tidy(key, s);
      };
    },
    /** A recording ended (■, ↑, or its field went away): recognize it; `keep` — where its words go with no field. */
    begin(key: string, audio: Promise<Blob> | Blob, then: VoiceThen, keep?: OnWords, whole?: WholeTarget): void {
      const s = slotOf(key);
      s.kept = null;
      s.keptChunked = null;
      s.keptWhole = null;
      goWhole(key, s, audio, then, d.newId(), keep, undefined, whole);
    },
    /** Starts a confirmed chunked recording (T-359): early chunks dispatch during speech, capped at 2 in flight. */
    beginChunked(key: string, config: ChunkedConfig, keep?: OnWords): ChunkedHandle {
      const s = slotOf(key);
      if (s.job) halt(s.job);
      s.kept = null;
      s.keptChunked = null;
      s.keptWhole = null;
      const sampleRate = config.sampleRate ?? 16000;
      const j: ChunkedJob = {
        kind: 'chunked',
        gen: 0,
        baseId: d.newId(),
        target: config.target,
        local: Boolean(config.local ?? config.whole?.local),
        archive: Boolean(config.archive),
        whole: config.whole,
        sampleRate,
        pauseSplit: config.pauseSplit,
        chunker: createVoiceChunker({ seconds: config.seconds, pauseSplit: config.pauseSplit, sampleRate }),
        cursor: 0,
        finalSamples: null,
        nextChunkIndex: 0,
        skippedChunks: 0,
        tailSkipped: false,
        stoppedAt: null,
        summarySent: false,
        then: 'field',
        keep,
        chunks: [],
        inflight: new Set(),
        stopped: false,
        tailFinalized: false,
        cancelled: false,
        delivered: false,
        away: d.hidden(),
        wasDeferred: false,
        earlyPaused: false,
        earlyStopped: false,
        autoFallbackPending: false,
        autoFallbackDone: false,
        autoFallbackTrigger: null,
        stopReason: '',
        stopOutcome: 'error',
        stopRetry: false,
        stopRetryWhole: false,
        stopSettings: false,
        lastFailReason: '',
        fullWav: null,
        lastSource: null,
      };
      s.job = j;
      ensureVisibility();
      show(key, s, null);

      return {
        feed(source: ChunkedSource) {
          if (s.job !== j || j.cancelled || j.stopped) return;
          j.lastSource = source;
          scheduleFromSource(j, source);
          dispatchChunked(key, s, j);
        },
        finish(fullAudio: Promise<Blob> | Blob, then: VoiceThen, finalKeep?: OnWords) {
          if (s.job !== j || j.cancelled || j.stopped) return;
          j.stopped = true;
          j.stoppedAt = nowMs();
          j.then = then;
          j.keep = finalKeep ?? j.keep;
          j.lastSource = null;
          show(key, s, null);
          void (async () => {
            let fullBlob: Blob | null = null;
            try {
              fullBlob = await fullAudio;
              if (s.job !== j || j.cancelled) return;
              j.fullWav = fullBlob;
              const buf = await fullBlob.arrayBuffer();
              if (s.job !== j || j.cancelled) return;
              const finalSamples = wavSampleCount(buf);
              j.finalSamples = finalSamples;
              const fullPcm = wavPcm16(buf);
              j.chunker.analyze({
                samples: () => fullPcm.length,
                readPcm: (start, end) => fullPcm.subarray(start, end),
              });
              if (j.autoFallbackPending) {
                // Early empty speech chunk already scheduled the single whole-recording fallback; skip slicing remainder.
                j.cursor = finalSamples;
              } else {
                // Always partition and keep the remaining non-empty audio regardless of earlyStopped/earlyPaused,
                // preserving strict fixed intervals (e.g. 5+5+4 s) while skipping silent intermediate slices (T-411).
                if (!j.pauseSplit) {
                  const targetSamples = j.chunker.targetSamples;
                  while (finalSamples - j.cursor >= targetSamples) {
                    const start = j.cursor;
                    const nextEnd = start + targetSamples;
                    const speech = j.chunker.analyzeSpeech(start, nextEnd);
                    j.cursor = nextEnd;
                    if (!speech.hasSpeech) {
                      skipIntermediateChunk(j, start, nextEnd, speech);
                      continue;
                    }
                    const sliceWav = sliceWavBuffer(buf, start, nextEnd, j.sampleRate);
                    enqueueChunk(j, sliceWav, speech);
                  }
                }
                if (finalSamples > j.cursor) {
                  const start = j.cursor;
                  const tailSpeech = j.chunker.analyzeSpeech(start, finalSamples);
                  j.cursor = finalSamples;
                  if (tailSpeech.hasSpeech) {
                    const tailWav = sliceWavBuffer(buf, start, finalSamples, j.sampleRate);
                    enqueueChunk(j, tailWav, tailSpeech);
                  } else if (j.chunks.length > 0) {
                    j.tailSkipped = true;
                    const tailIndex = j.nextChunkIndex++;
                    emitChunkEvent({
                      kind: 'tail_skipped',
                      chunk_index: tailIndex,
                      duration_ms: tailSpeech.durationMs,
                      bytes: WAV_HEADER_BYTES + (finalSamples - start) * 2,
                      pause_split: j.pauseSplit,
                      reason: tailSpeech.reason ?? 'noise',
                      ...acousticPayload(acousticsOf(tailSpeech)),
                    });
                  }
                }
              }
              j.tailFinalized = true;
              if (!j.earlyStopped && !j.earlyPaused) dispatchChunked(key, s, j);
              maybeSettleChunked(key, s, j);
            } catch (e) {
              if (s.job !== j || j.cancelled) return;
              emitChunkedSummary(j, 'error', j.autoFallbackDone);
              haltChunked(j);
              s.keptChunked = null;
              s.keptWhole = fullBlob ? { whole: j.whole, audio: fullBlob, then: j.then, keep: j.keep } : null;
              s.job = null;
              show(key, s, {
                text: sentence((e as Error)?.message || 'Не удалось прочитать запись'),
                retry: false,
                ...(fullBlob ? { retryWhole: true } : {}),
                settings: false,
              });
            }
          })();
        },
        isActive: () => s.job === j && !j.cancelled && !j.stopped,
      };
    },
    /** «Повторить»: the kept recording again, or ONLY the failed/pending chunks of a chunked recording under their ids. */
    retry(key: string, keep?: OnWords): void {
      const s = slots.get(key);
      if (!s || s.job) return;
      if (s.keptChunked) {
        const j = s.keptChunked;
        s.keptChunked = null;
        // Bump generation so any deferred wait/timer left over from an earlier attempt cannot fire into this retry.
        j.gen++;
        j.cancelled = false;
        j.earlyStopped = false;
        j.earlyPaused = false;
        j.autoFallbackPending = false;
        j.autoFallbackTrigger = null;
        j.stopReason = '';
        j.stopOutcome = 'error';
        j.lastFailReason = '';
        j.summarySent = false;
        j.stoppedAt = nowMs();
        // Preserve the original delivery handler captured when ↑ was pressed.
        j.keep = j.keep ?? keep;
        j.away = d.hidden();
        for (const c of j.chunks) {
          if (c.status === 'failed') {
            c.status = 'pending';
            c.tries = 0;
            c.emptySpeech = false;
          }
        }
        s.job = j;
        ensureVisibility();
        show(key, s, null);
        dispatchChunked(key, s, j);
        maybeSettleChunked(key, s, j);
        return;
      }
      const k = s.kept;
      if (!k) return;
      goWhole(key, s, k.audio, k.then, k.id, k.keep ?? keep, undefined, k.whole);
    },
    /** «Распознать целиком»: sends the preserved full WAV of a chunked recording once as a normal request under a new id. */
    retryWhole(key: string, keep?: OnWords): void {
      const s = slots.get(key);
      const whole = s?.keptWhole;
      if (!s || !whole || s.job) return;
      s.kept = null;
      s.keptChunked = null;
      s.keptWhole = null;
      goWhole(key, s, whole.audio, whole.then, d.newId(), whole.keep ?? keep, undefined, whole.whole);
    },
    /** × or Esc: the recognition is dropped, and its recording with it. */
    cancel(key: string): void {
      const s = slots.get(key);
      if (!s?.job) return;
      if (s.job.kind === 'whole' && s.job.fallback) {
        const fb = s.job.fallback;
        emitChunkEvent({
          kind: 'auto_fallback_whole',
          chunk_index: fb.triggerChunkIndex,
          duration_ms: fb.triggerDurationMs,
          bytes: fb.triggerBytes,
          full_duration_ms: fb.fullDurationMs,
          ...(s.kept ? { full_bytes: s.kept.audio.size } : {}),
          pause_split: fb.pauseSplit,
          outcome: 'cancelled',
          ...acousticPayload(fb.triggerAcoustics),
        });
        emitFallbackSummary(fb, 'cancelled', s.kept?.audio.size);
      } else if (s.job.kind === 'chunked' && s.job.stopped) {
        emitChunkedSummary(s.job, 'cancelled', s.job.autoFallbackDone);
      }
      halt(s.job);
      s.job = null;
      s.kept = null;
      s.keptChunked = null;
      s.keptWhole = null;
      show(key, s, s.view.problem);
    },
    /** Why the microphone gave no recording (the field's own trouble). */
    fail(key: string, problem: VoiceProblem): void {
      const s = slotOf(key);
      show(key, s, problem);
    },
    /** A new recording starts, or the line is put away: no reason shown, no recording kept. */
    clear(key: string): void {
      const s = slots.get(key);
      if (!s) return;
      s.kept = null;
      s.keptChunked = null;
      s.keptWhole = null;
      show(key, s, null);
    },
    /** The field went and takes its recognition with it. */
    forget(key: string): void {
      const s = slots.get(key);
      if (!s) return;
      if (s.job) halt(s.job);
      s.job = null;
      s.kept = null;
      s.keptChunked = null;
      s.keptWhole = null;
      show(key, s, null);
    },
  };
}
