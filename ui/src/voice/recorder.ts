/**
 * The microphone of the voice input (T-105, T-315, T-330, T-340, T-366):
 * - Opens `getUserMedia` with echoCancellation, noiseSuppression and autoGainControl disabled on Chrome, Firefox,
 *   mobile browsers and desktop macOS Safari 27+ (WebKit 318164@main fixed bug 320452); on desktop macOS Safari < 27
 *   (or unparseable version) keeps standard `echoCancellation: true` to work around WebKit bug 320452 (unconditional
 *   CoreAudio VPIO prewarm + 3 s deallocateStoredVPIOUnit interrupting HALOutput mid-dictation).
 * - Reuses a single AudioContext and loaded AudioWorklet module across recordings via `ctx.suspend()` on stop/cancel
 *   (always disconnecting the graph and stopping all MediaStream tracks), closing and recreating from scratch on
 *   `closed` state, resume timeout/failure, or node/connection errors.
 * - On Android, when `enumerateDevices()` reports a Bluetooth audio input without a wired/USB headset, targets the
 *   phone's built-in microphone (`Speakerphone`, fallback `Headset earpiece`) via `deviceId` so Chromium does not
 *   switch Bluetooth headphones from A2DP stereo into HFP/SCO call mode; falls back safely to default constraints.
 * - Prefers direct PCM capture through an AudioWorklet resampled incrementally to 16 kHz mono WAV (no Safari AAC/MP4
 *   muxer priming delay and no decodeAudioData roundtrip), bounded by VOICE_AUDIO_BYTES_MAX, with automatic fallback
 *   to MediaRecorder + `toWav`.
 * - Awaits `ctx.resume()` and holds resolving until the first non-zero sample arrives (with a safety timeout for
 *   hardware-muted microphones and immediate AbortSignal cleanup on Esc/×), starting both the timer and audio
 *   accumulation at live signal.
 *
 * The microphone needs a secure page: the board on the PC (127.0.0.1 counts) and the phone through the https address
 * of the remote access both are.
 */
import { VOICE_AUDIO_BYTES_MAX } from '@shared/api';
import { deviceBrowser, deviceOs } from '../remote/device';
import { TARGET_SAMPLE_RATE, createPcmStream, encodeWav, hasSignal, levelOf, mixDown } from './audio';

export type MicProblem = 'insecure' | 'unsupported' | 'denied' | 'missing' | 'busy' | 'failed';

export class MicError extends Error {
  constructor(
    readonly problem: MicProblem,
    message: string,
  ) {
    super(message);
    this.name = 'MicError';
  }
}

/** Live PCM read handle exposed only by the direct AudioWorklet recorder (undefined for MediaRecorder fallback). */
export interface PcmCaptureSource {
  readonly sampleRate: number;
  samples(): number;
  readPcm(startSample: number, endSample: number): Int16Array;
  sliceWav(startSample: number, endSample: number): ArrayBuffer;
  onData(fn: () => void): () => void;
}

export interface Recording {
  /** the loudness now, 0…1 */
  level(): number;
  /** seconds since live signal began */
  seconds(): number;
  /** live 16 kHz mono PCM view while recording via AudioWorklet (absent on MediaRecorder fallback) */
  readonly pcm?: PcmCaptureSource;
  /** ends the recording: WAV 16 kHz mono (AudioWorklet) or the recorder's own type (MediaRecorder fallback) */
  stop(): Promise<Blob>;
  /** ends it and drops the sound */
  cancel(): void;
}

export interface StartRecordingOptions {
  /** Aborts opening the microphone or waiting for the first non-zero sample, releasing tracks and AudioContext at once. */
  signal?: AbortSignal;
  /** Safety timeout (ms) while waiting for the first non-zero sample (hardware-muted microphone). */
  signalTimeoutMs?: number;
  /** Called once if the underlying audio track ends unexpectedly (device unplugged / OS revoked mic) while recording. */
  onEnded?: () => void;
}

/** Safety timeout while waiting for the first non-zero mic sample before starting anyway (ms). */
export const SIGNAL_WAIT_MS = 1800;

/** Timeout for AudioContext.resume() so a blocked autoplay gate cannot hang startup forever. */
const RESUME_TIMEOUT_MS = 1500;

/** Wait for the AudioWorklet to flush its final partial batch on stop() before releasing. */
const FLUSH_TIMEOUT_MS = 60;

/** Polling step for AnalyserNode first-signal detection in the MediaRecorder fallback path. */
const ANALYSER_POLL_MS = 20;

/** Samples per posted PCM batch once live (~10.7 ms at 48 kHz; first live quantum flushes immediately). */
const WORKLET_BATCH_SAMPLES = 512;

/** Stale-level cutoff (ms) when no AudioWorklet chunk has arrived recently. */
const LEVEL_STALE_MS = 150;

export const PCM_WORKLET_NAME = 'qed-pcm-capture';

/**
 * Self-contained AudioWorkletProcessor script (ES6 only — safe on Safari 16+): drops leading all-zero warmup quanta,
 * flushes the first non-zero quantum immediately for minimum startup latency, mixes multi-channel inputs down to mono,
 * and transfers batched Float32Array chunks to the main thread.
 */
export const PCM_WORKLET_SOURCE = `
class QedPcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    var opts = options && options.processorOptions;
    this.batchSize = (opts && opts.batchSize) || 512;
    this.buf = new Float32Array(this.batchSize);
    this.pos = 0;
    this.live = false;
    this.stopped = false;
    this.port.onmessage = (ev) => {
      var msg = ev.data;
      if (!msg) return;
      if (msg.type === 'force-live') {
        this.live = true;
      } else if (msg.type === 'flush') {
        this.flush(true);
        this.port.postMessage({ type: 'flushed' });
      } else if (msg.type === 'stop') {
        this.stopped = true;
        this.pos = 0;
      }
    };
  }
  flush(force) {
    if (this.pos === 0) return;
    if (!force && this.pos < this.batchSize) return;
    var out = this.pos === this.batchSize ? this.buf : this.buf.slice(0, this.pos);
    this.buf = new Float32Array(this.batchSize);
    this.pos = 0;
    this.port.postMessage({ type: 'pcm', samples: out }, [out.buffer]);
  }
  process(inputs) {
    if (this.stopped) return false;
    var input = inputs && inputs[0];
    if (!input || !input.length) return true;
    var ch0 = input[0];
    if (!ch0 || !ch0.length) return true;
    var len = ch0.length;
    var channels = input.length;
    var chunk;
    if (channels === 1) {
      chunk = ch0;
    } else {
      chunk = new Float32Array(len);
      for (var c = 0; c < channels; c++) {
        var ch = input[c];
        if (!ch) continue;
        for (var j = 0; j < len; j++) chunk[j] += ch[j] / channels;
      }
    }
    if (!this.live) {
      var nonZero = false;
      for (var i = 0; i < len; i++) {
        var s = chunk[i];
        if (s !== 0 && Number.isFinite(s)) {
          nonZero = true;
          break;
        }
      }
      if (!nonZero) return true;
      this.live = true;
      var first = new Float32Array(chunk);
      this.port.postMessage({ type: 'pcm', samples: first, signal: true }, [first.buffer]);
      return true;
    }
    var offset = 0;
    while (offset < len) {
      var take = Math.min(len - offset, this.batchSize - this.pos);
      this.buf.set(chunk.subarray(offset, offset + take), this.pos);
      this.pos += take;
      offset += take;
      if (this.pos >= this.batchSize) this.flush(false);
    }
    return true;
  }
}
registerProcessor('${PCM_WORKLET_NAME}', QedPcmCapture);
`;

/** The MediaRecorder fallback formats, the best first: opus is small, mp4 is Safari's. */
const TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg'];

type AudioCtor = typeof AudioContext;
type OfflineCtor = typeof OfflineAudioContext;

interface RecorderGlobals {
  isSecureContext?: boolean;
  navigator?: Navigator;
  AudioContext?: AudioCtor;
  webkitAudioContext?: AudioCtor;
  AudioWorkletNode?: typeof AudioWorkletNode;
  MediaRecorder?: typeof MediaRecorder;
  OfflineAudioContext?: OfflineCtor;
  webkitOfflineAudioContext?: OfflineCtor;
  URL?: typeof URL;
}

const globals = (): RecorderGlobals => globalThis as unknown as RecorderGlobals;
const audioContext = (): AudioCtor | undefined => {
  const g = globals();
  return g.AudioContext ?? g.webkitAudioContext;
};

function abortError(): Error {
  return Object.assign(new Error('Запись отменена'), { name: 'AbortError' });
}

function micError(e: unknown): MicError {
  const name = (e as { name?: string } | null)?.name ?? '';
  if (name === 'NotAllowedError' || name === 'SecurityError')
    return new MicError('denied', 'Браузер не дал микрофон → разреши его этой странице: значок слева в адресной строке');
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return new MicError('missing', 'Микрофон не найден → подключи его');
  if (name === 'NotReadableError' || name === 'AbortError') return new MicError('busy', 'Микрофон занят другой программой или не отвечает');
  return new MicError('failed', `Микрофон не включился: ${(e as Error)?.message ?? String(e)}`);
}

/**
 * Awaits `promise` unless `signal` aborts first. If `promise` resolves after an abort, `onLateResolve` cleans up the
 * late resource (e.g. stops MediaStream tracks) so nothing leaks.
 */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal, onLateResolve?: (value: T) => void): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    if (onLateResolve) void promise.then(onLateResolve, () => {});
    else void promise.catch(() => {});
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) {
          onLateResolve?.(value);
          return;
        }
        settled = true;
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}

async function loadWorkletModule(ctx: AudioContext): Promise<boolean> {
  const g = globals();
  if (!ctx.audioWorklet || typeof g.AudioWorkletNode === 'undefined' || typeof g.URL?.createObjectURL !== 'function') return false;
  const url = g.URL.createObjectURL(new Blob([PCM_WORKLET_SOURCE], { type: 'text/javascript' }));
  try {
    await ctx.audioWorklet.addModule(url);
    return true;
  } catch {
    return false;
  } finally {
    g.URL.revokeObjectURL?.(url);
  }
}

interface AudioEngine {
  ctor: AudioCtor;
  ctx: AudioContext;
  pooled: boolean;
  inUse: boolean;
  worklet: Promise<boolean>;
  workletFailed: boolean;
  suspending: Promise<void> | null;
  resumePending: Promise<'ok' | 'rejected'> | null;
  resumeSettled: 'none' | 'ok' | 'rejected';
  resumeRacedSuspend: boolean;
}

let sharedEngine: AudioEngine | null = null;

/** Drops and closes any cached suspended AudioContext (used by tests and explicit teardown). */
export function resetSharedAudioContext(): void {
  const prev = sharedEngine;
  sharedEngine = null;
  if (!prev) return;
  prev.inUse = false;
  prev.suspending = null;
  prev.resumePending = null;
  try {
    if (prev.ctx.state !== 'closed') {
      void prev.ctx.close().catch(() => {});
    }
  } catch {
    // ignore
  }
}

function unpoolEngine(engine: AudioEngine | null): void {
  if (!engine) return;
  engine.pooled = false;
  if (sharedEngine === engine) sharedEngine = null;
}

function disposeEngine(engine: AudioEngine | null): void {
  if (!engine) return;
  engine.inUse = false;
  engine.pooled = false;
  engine.suspending = null;
  engine.resumePending = null;
  if (sharedEngine === engine) sharedEngine = null;
  try {
    if (engine.ctx.state !== 'closed') {
      void engine.ctx.close().catch(() => {});
    }
  } catch {
    // ignore
  }
}

function startResume(engine: AudioEngine): void {
  engine.resumeSettled = 'none';
  engine.resumeRacedSuspend = engine.suspending !== null;
  const state = engine.ctx.state as string;
  if (state === 'closed') return;
  if (state !== 'running' || engine.suspending !== null) {
    try {
      const p = engine.ctx.resume();
      const tracked: Promise<'ok' | 'rejected'> = p.then(
        () => {
          if (engine.resumePending === tracked) {
            engine.resumePending = null;
            engine.resumeSettled = 'ok';
          }
          return 'ok' as const;
        },
        () => {
          if (engine.resumePending === tracked) {
            engine.resumePending = null;
            engine.resumeSettled = 'rejected';
          }
          return 'rejected' as const;
        },
      );
      engine.resumePending = tracked;
    } catch {
      engine.resumePending = null;
      engine.resumeSettled = 'rejected';
    }
  }
}

function createEngine(Ctx: AudioCtor, pooled: boolean): AudioEngine | null {
  let ctx: AudioContext;
  try {
    ctx = new Ctx();
  } catch {
    return null;
  }
  const g = globals();
  const hasWorkletApi = !!ctx.audioWorklet && typeof g.AudioWorkletNode !== 'undefined' && typeof g.URL?.createObjectURL === 'function';
  const engine: AudioEngine = {
    ctor: Ctx,
    ctx,
    pooled,
    inUse: true,
    worklet: Promise.resolve(false),
    workletFailed: false,
    suspending: null,
    resumePending: null,
    resumeSettled: 'none',
    resumeRacedSuspend: false,
  };
  startResume(engine);
  if (hasWorkletApi) {
    engine.worklet = loadWorkletModule(ctx).then((ok) => {
      engine.workletFailed = !ok;
      return ok;
    });
  }
  if (pooled) sharedEngine = engine;
  return engine;
}

function acquireEngine(Ctx: AudioCtor): { engine: AudioEngine; reused: boolean } | null {
  if (sharedEngine && sharedEngine.ctor !== Ctx) {
    // Constructor changed (e.g. fresh test stub): drop stale reference without mutating the old stub.
    sharedEngine = null;
  }
  if (sharedEngine) {
    if (sharedEngine.inUse) {
      const isolated = createEngine(Ctx, false);
      return isolated ? { engine: isolated, reused: false } : null;
    }
    const state = sharedEngine.ctx.state as string;
    if (state === 'closed' || sharedEngine.workletFailed) {
      disposeEngine(sharedEngine);
    } else {
      const engine = sharedEngine;
      engine.inUse = true;
      startResume(engine);
      return { engine, reused: true };
    }
  }
  const fresh = createEngine(Ctx, true);
  return fresh ? { engine: fresh, reused: false } : null;
}

function suspendEngine(engine: AudioEngine): void {
  if (engine.inUse || sharedEngine !== engine) return;
  if (engine.ctx.state === 'closed' || engine.workletFailed || typeof engine.ctx.suspend !== 'function') {
    disposeEngine(engine);
    return;
  }
  if (engine.ctx.state === 'suspended' && !engine.suspending) return;
  try {
    const sp = engine.ctx.suspend();
    engine.suspending = sp;
    void sp.then(
      () => {
        if (engine.suspending === sp) engine.suspending = null;
        if (!engine.inUse && sharedEngine === engine && engine.ctx.state === 'closed') {
          disposeEngine(engine);
        }
      },
      () => {
        if (engine.suspending === sp) engine.suspending = null;
        if (!engine.inUse && sharedEngine === engine) {
          disposeEngine(engine);
        }
      },
    );
  } catch {
    disposeEngine(engine);
  }
}

function releaseEngine(engine: AudioEngine | null): void {
  if (!engine) return;
  if (
    !engine.pooled ||
    sharedEngine !== engine ||
    engine.workletFailed ||
    engine.resumePending !== null ||
    engine.resumeSettled === 'rejected' ||
    engine.ctx.state === 'closed' ||
    typeof engine.ctx.suspend !== 'function'
  ) {
    disposeEngine(engine);
    return;
  }
  engine.inUse = false;
  engine.resumeSettled = 'none';
  suspendEngine(engine);
}

async function awaitWithTimeout<T>(p: Promise<T>, onTimeout: T, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw abortError();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const done = (val?: T, err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(val as T);
    };
    const onAbort = () => done(undefined, abortError());
    const timer = setTimeout(() => done(onTimeout), RESUME_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => done(v),
      () => done(onTimeout),
    );
  });
}

async function resumeEngine(engine: AudioEngine, signal?: AbortSignal): Promise<boolean> {
  const state = (): AudioContextState => engine.ctx.state;
  if (signal?.aborted) throw abortError();
  if (state() === 'closed') return false;

  const hadSuspendInFlight = engine.suspending !== null || engine.resumeRacedSuspend;
  if (engine.suspending) {
    const spResult = await awaitWithTimeout(
      engine.suspending.then(
        () => 'ok' as const,
        () => 'rejected' as const,
      ),
      'timeout' as const,
      signal,
    );
    if (signal?.aborted) throw abortError();
    if (spResult === 'timeout' || state() === 'closed') return false;
  }

  let initialResult: 'none' | 'ok' | 'rejected' | 'timeout' = engine.resumeSettled;
  if (engine.resumePending) {
    initialResult = await awaitWithTimeout(engine.resumePending, 'timeout' as const, signal);
    if (signal?.aborted) throw abortError();
  }

  if (state() === 'running') return true;
  if (state() === 'closed') return false;
  if (initialResult === 'timeout') return false;
  if (initialResult === 'rejected' && !hadSuspendInFlight) return false;

  let retryP: Promise<'ok' | 'rejected'>;
  try {
    const p = engine.ctx.resume();
    const tracked: Promise<'ok' | 'rejected'> = p.then(
      () => {
        if (engine.resumePending === tracked) {
          engine.resumePending = null;
          engine.resumeSettled = 'ok';
        }
        return 'ok' as const;
      },
      () => {
        if (engine.resumePending === tracked) {
          engine.resumePending = null;
          engine.resumeSettled = 'rejected';
        }
        return 'rejected' as const;
      },
    );
    engine.resumePending = tracked;
    retryP = tracked;
  } catch {
    engine.resumeSettled = 'rejected';
    return false;
  }

  const retryResult = await awaitWithTimeout(retryP, 'timeout' as const, signal);
  if (signal?.aborted) throw abortError();
  return retryResult === 'ok' && state() === 'running';
}

function watchTrackEnd(stream: MediaStream, onEnded?: () => void): () => void {
  if (!onEnded) return () => {};
  let fired = false;
  const handler = () => {
    if (fired) return;
    fired = true;
    onEnded();
  };
  const tracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : stream.getTracks();
  const attached: MediaStreamTrack[] = [];
  for (const t of tracks) {
    if (typeof t.addEventListener === 'function') {
      t.addEventListener('ended', handler);
      attached.push(t);
    }
  }
  return () => {
    fired = true;
    for (const t of attached) {
      t.removeEventListener?.('ended', handler);
    }
  };
}

function hasEndedTrack(stream: MediaStream): boolean {
  const tracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : stream.getTracks();
  return tracks.some((t) => (t as { readyState?: string }).readyState === 'ended');
}

async function tryStartWorklet(
  ctx: AudioContext,
  stream: MediaStream,
  signalTimeoutMs: number,
  onRelease: () => void,
  signal?: AbortSignal,
  onEnded?: () => void,
): Promise<Recording | null> {
  const g = globals();
  const WorkletNodeCtor = g.AudioWorkletNode;
  if (!WorkletNodeCtor) return null;

  let src: MediaStreamAudioSourceNode | null = null;
  let node: AudioWorkletNode | null = null;
  let sink: GainNode | null = null;

  const disconnectGraph = () => {
    if (node) {
      try {
        node.port.postMessage({ type: 'stop' });
      } catch {
        // ignore if port already closed
      }
      node.port.onmessage = null;
    }
    try {
      src?.disconnect();
    } catch {
      // ignore
    }
    try {
      node?.disconnect();
    } catch {
      // ignore
    }
    try {
      sink?.disconnect();
    } catch {
      // ignore
    }
  };

  const pcm = createPcmStream({
    inputRate: ctx.sampleRate || TARGET_SAMPLE_RATE,
    targetRate: TARGET_SAMPLE_RATE,
    maxBytes: VOICE_AUDIO_BYTES_MAX,
  });

  let live = false;
  let t0 = 0;
  let ended = false;
  let lastLevel = 0;
  let peakLevel = 0;
  let hasUnreadPeak = false;
  let lastLevelAt = 0;
  let flushDone: (() => void) | null = null;
  let onReady: (() => void) | null = null;
  let detachTrackEnd: (() => void) | null = null;
  const dataListeners = new Set<() => void>();

  const release = () => {
    if (ended) return;
    ended = true;
    detachTrackEnd?.();
    detachTrackEnd = null;
    dataListeners.clear();
    const done = flushDone;
    flushDone = null;
    done?.();
    disconnectGraph();
    for (const t of stream.getTracks()) t.stop();
    onRelease();
  };

  const acceptChunk = (samples: Float32Array) => {
    pcm.push(samples);
    const lvl = levelOf(samples);
    lastLevel = lvl;
    peakLevel = hasUnreadPeak ? Math.max(peakLevel, lvl) : lvl;
    hasUnreadPeak = true;
    lastLevelAt = performance.now();
    for (const fn of [...dataListeners]) fn();
  };

  const activate = (firstChunk?: Float32Array) => {
    if (live || ended) return;
    live = true;
    t0 = performance.now();
    if (firstChunk) {
      acceptChunk(firstChunk);
    } else if (node) {
      try {
        node.port.postMessage({ type: 'force-live' });
      } catch {
        // ignore
      }
    }
    const ready = onReady;
    onReady = null;
    ready?.();
  };

  try {
    src = ctx.createMediaStreamSource(stream);
    node = new WorkletNodeCtor(ctx, PCM_WORKLET_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      processorOptions: { batchSize: WORKLET_BATCH_SAMPLES },
    });
    node.port.onmessage = (ev: MessageEvent) => {
      if (ended) return;
      const msg = ev.data as { type?: string; samples?: unknown; signal?: boolean } | null;
      if (!msg) return;
      if (msg.type === 'flushed') {
        const done = flushDone;
        flushDone = null;
        done?.();
        return;
      }
      if (msg.type !== 'pcm' || !(msg.samples instanceof Float32Array)) return;
      if (!live) {
        if (!msg.signal && !hasSignal(msg.samples)) return;
        activate(msg.samples);
        return;
      }
      acceptChunk(msg.samples);
    };
    src.connect(node);
    // Connect through a zero-gain sink to destination so Safari/WebKit always pulls process() without audible output.
    if (typeof ctx.createGain === 'function' && ctx.destination) {
      sink = ctx.createGain();
      sink.gain.value = 0;
      node.connect(sink);
      sink.connect(ctx.destination);
    }
  } catch {
    disconnectGraph();
    return null;
  }

  // Wait for the first non-zero sample, safety timeout, or immediate cancellation.
  if (!live) {
    if (signal?.aborted) {
      release();
      throw abortError();
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const clean = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        onReady = null;
      };
      onReady = () => {
        if (settled) return;
        settled = true;
        clean();
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clean();
        release();
        reject(abortError());
      };
      const timer = setTimeout(() => {
        activate();
      }, Math.max(0, signalTimeoutMs));
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  if (signal?.aborted) {
    release();
    throw abortError();
  }
  if (hasEndedTrack(stream)) {
    release();
    throw new MicError('busy', 'Микрофон отключился → проверь подключение');
  }
  detachTrackEnd = watchTrackEnd(stream, () => {
    if (!ended) onEnded?.();
  });

  const workletNode = node;
  const pcmSource: PcmCaptureSource = {
    get sampleRate() {
      return pcm.sampleRate;
    },
    samples: () => pcm.samples,
    readPcm: (start, end) => pcm.readPcm(start, end),
    sliceWav: (start, end) => pcm.sliceWav(start, end),
    onData: (fn) => {
      if (ended) return () => {};
      dataListeners.add(fn);
      return () => {
        dataListeners.delete(fn);
      };
    },
  };
  return {
    pcm: pcmSource,
    level: () => {
      if (ended || !live) return 0;
      if (hasUnreadPeak) {
        hasUnreadPeak = false;
        return peakLevel;
      }
      if (performance.now() - lastLevelAt > LEVEL_STALE_MS) return 0;
      return lastLevel;
    },
    seconds: () => (live ? Math.max(0, (performance.now() - t0) / 1000) : 0),
    stop: async () => {
      if (!ended) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            flushDone = null;
            resolve();
          }, FLUSH_TIMEOUT_MS);
          flushDone = () => {
            clearTimeout(timer);
            resolve();
          };
          try {
            workletNode.port.postMessage({ type: 'flush' });
          } catch {
            clearTimeout(timer);
            flushDone = null;
            resolve();
          }
        });
        release();
      }
      return new Blob([pcm.toWav()], { type: 'audio/wav' });
    },
    cancel: () => {
      release();
    },
  };
}

async function waitForAnalyserSignal(analyser: AnalyserNode, frame: Float32Array<ArrayBuffer>, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw abortError();
  analyser.getFloatTimeDomainData(frame);
  if (hasSignal(frame)) return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const clean = () => {
      clearInterval(poll);
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clean();
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => finish(abortError());
    const poll = setInterval(() => {
      analyser.getFloatTimeDomainData(frame);
      if (hasSignal(frame)) finish();
    }, ANALYSER_POLL_MS);
    const timer = setTimeout(() => finish(), Math.max(0, timeoutMs));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function startMediaRecorder(
  engine: AudioEngine | null,
  resumed: boolean,
  stream: MediaStream,
  signalTimeoutMs: number,
  onRelease: () => void,
  signal?: AbortSignal,
  onEnded?: () => void,
): Promise<Recording> {
  const g = globals();
  const ctx = engine?.ctx ?? null;
  const stopAll = () => {
    for (const t of stream.getTracks()) t.stop();
    onRelease();
  };
  if (signal?.aborted) {
    stopAll();
    throw abortError();
  }
  const RecorderCtor = g.MediaRecorder;
  if (typeof RecorderCtor === 'undefined') {
    stopAll();
    throw new MicError('unsupported', 'Этот браузер не умеет записывать звук');
  }
  const type = TYPES.find((t) => RecorderCtor.isTypeSupported?.(t));
  let rec: MediaRecorder;
  try {
    rec = new RecorderCtor(stream, type ? { mimeType: type } : undefined);
  } catch (e) {
    stopAll();
    throw micError(e);
  }
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data);
  };
  let src: MediaStreamAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;
  let sink: GainNode | null = null;
  let frame: Float32Array<ArrayBuffer> | null = null;
  if (ctx) {
    try {
      src = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      src.connect(analyser);
      if (typeof ctx.createGain === 'function' && ctx.destination) {
        sink = ctx.createGain();
        sink.gain.value = 0;
        analyser.connect(sink);
        sink.connect(ctx.destination);
      }
      frame = new Float32Array(analyser.fftSize);
    } catch {
      try {
        src?.disconnect();
      } catch {
        // ignore
      }
      try {
        analyser?.disconnect();
      } catch {
        // ignore
      }
      try {
        sink?.disconnect();
      } catch {
        // ignore
      }
      src = null;
      analyser = null;
      sink = null;
      frame = null;
      unpoolEngine(engine);
    }
  }
  let ended = false;
  let detachTrackEnd: (() => void) | null = null;
  const release = () => {
    if (ended) return;
    ended = true;
    detachTrackEnd?.();
    detachTrackEnd = null;
    try {
      src?.disconnect();
    } catch {
      // ignore
    }
    try {
      analyser?.disconnect();
    } catch {
      // ignore
    }
    try {
      sink?.disconnect();
    } catch {
      // ignore
    }
    for (const t of stream.getTracks()) t.stop();
    onRelease();
  };

  if (analyser && frame && resumed) {
    try {
      await waitForAnalyserSignal(analyser, frame, signalTimeoutMs, signal);
    } catch (e) {
      release();
      throw e;
    }
  }
  if (signal?.aborted) {
    release();
    throw abortError();
  }
  if (hasEndedTrack(stream)) {
    release();
    throw new MicError('busy', 'Микрофон отключился → проверь подключение');
  }

  const t0 = performance.now();
  let trackLostFired = false;
  const notifyLost = () => {
    if (ended || trackLostFired) return;
    trackLostFired = true;
    onEnded?.();
  };
  detachTrackEnd = watchTrackEnd(stream, notifyLost);
  rec.onerror = () => notifyLost();
  rec.start(250);
  return {
    level: () => {
      if (!analyser || !frame || ended) return 0;
      analyser.getFloatTimeDomainData(frame);
      return levelOf(frame);
    },
    seconds: () => Math.max(0, (performance.now() - t0) / 1000),
    stop: () =>
      new Promise<Blob>((resolve, reject) => {
        if (rec.state === 'inactive') {
          release();
          resolve(new Blob(chunks, { type: rec.mimeType || type || 'audio/webm' }));
          return;
        }
        rec.onstop = () => {
          release();
          resolve(new Blob(chunks, { type: rec.mimeType || type || 'audio/webm' }));
        };
        rec.onerror = () => {
          release();
          reject(new MicError('failed', 'Запись прервалась'));
        };
        rec.stop();
      }),
    cancel: () => {
      rec.ondataavailable = null;
      rec.onstop = null;
      if (rec.state !== 'inactive') rec.stop();
      release();
    },
  };
}

export interface RecorderEnv {
  userAgent?: string;
  maxTouchPoints?: number;
}

export type AudioDeviceLike = Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>;

const BT_LABEL_RE = /bluetooth/i;
const WIRED_OR_USB_LABEL_RE = /(?:^|[^a-z0-9])(wired|usb)(?:$|[^a-z0-9])/i;
const SPEAKERPHONE_LABEL_RE = /speakerphone/i;
const EARPIECE_LABEL_RE = /earpiece/i;

function isConcreteDeviceId(deviceId: string): boolean {
  const id = deviceId.trim().toLowerCase();
  return id.length > 0 && id !== 'default' && id !== 'communications';
}

/** First macOS Safari major version containing WebKit fix 318164@main (bug 320452, STP 251 / Safari 27). */
const MAC_SAFARI_VPIO_FIX_MAJOR = 27;

/** Matches Safari's `Version/<major>[.<minor>...]` token without lookbehind (Safari 16 compatible). */
const SAFARI_VERSION_RE = /(?:^|\s)Version\/(\d+)(?:[.\s]|$)/;

/** Extracts the major Safari version from a `Version/X` UA token, or `null` when absent or unparseable. */
export function safariMajorVersion(ua: string): number | null {
  if (!ua) return null;
  const match = SAFARI_VERSION_RE.exec(ua);
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  return Number.isFinite(major) ? major : null;
}

/**
 * Desktop macOS Safari (excluding iPhone, iPad desktop UA with touch, and non-Safari browsers on Mac).
 */
export function isMacSafari(env?: RecorderEnv | null): boolean {
  const ua = env?.userAgent ?? '';
  if (!ua) return false;
  return deviceOs({ ua, touch: env?.maxTouchPoints ?? 0 }) === 'Mac' && deviceBrowser(ua) === 'Safari';
}

/**
 * Desktop macOS Safari versions affected by WebKit bug 320452 (`Version/<major> < 27`, or unparseable version as a
 * safe fallback): GPUConnectionToWebProcess prewarms a VPIO unit unconditionally on macOS capture start, interrupting
 * `echoCancellation: false` capture both on start and 3 s later on `deallocateStoredVPIOUnit`.
 * Desktop macOS Safari 27+ includes WebKit 318164@main and uses fast raw HALOutput capture like Chrome and mobile.
 */
export function needsMacSafariEchoWorkaround(env?: RecorderEnv | null): boolean {
  if (!isMacSafari(env)) return false;
  const major = safariMajorVersion(env?.userAgent ?? '');
  return major === null || major < MAC_SAFARI_VPIO_FIX_MAJOR;
}

/** Android browsers (`deviceOs === 'Android'`); excludes desktop OSes, iPhone and iPad. */
export function isAndroid(env?: RecorderEnv | null): boolean {
  const ua = env?.userAgent ?? '';
  if (!ua) return false;
  return deviceOs({ ua, touch: env?.maxTouchPoints ?? 0 }) === 'Android';
}

/**
 * Picks the phone's built-in microphone (`Speakerphone`, fallback `Headset earpiece`) on Android when a Bluetooth
 * audio input is present and no wired/USB headset is attached, keeping Bluetooth headphones in A2DP stereo instead of
 * Chromium's `CommunicationDeviceSelector.selectDefaultDevice` switching them to HFP/SCO call mode.
 * Returns `null` if labels are unavailable (before permission), no Bluetooth input exists, a wired/USB headset is
 * present, or no concrete built-in microphone id is found.
 */
export function pickAndroidBuiltInMic(devices: readonly AudioDeviceLike[]): string | null {
  if (!Array.isArray(devices)) return null;
  const inputs = devices.filter((d) => d.kind === 'audioinput');
  let hasBluetooth = false;
  for (const d of inputs) {
    const label = d.label ?? '';
    if (!label) continue;
    if (WIRED_OR_USB_LABEL_RE.test(label)) return null;
    if (BT_LABEL_RE.test(label)) hasBluetooth = true;
  }
  if (!hasBluetooth) return null;

  let earpieceId: string | null = null;
  for (const d of inputs) {
    const id = d.deviceId ?? '';
    if (!isConcreteDeviceId(id)) continue;
    const label = d.label ?? '';
    if (!label || BT_LABEL_RE.test(label) || WIRED_OR_USB_LABEL_RE.test(label)) continue;
    if (SPEAKERPHONE_LABEL_RE.test(label)) return id;
    if (!earpieceId && EARPIECE_LABEL_RE.test(label)) earpieceId = id;
  }
  return earpieceId;
}

/** `getUserMedia` constraints: echo cancellation on affected macOS Safari (< 27); raw mono capture elsewhere. */
export function audioConstraints(env?: RecorderEnv | null, deviceId?: string | null): MediaStreamConstraints {
  const audio: MediaTrackConstraints = needsMacSafariEchoWorkaround(env)
    ? {
        echoCancellation: true,
        channelCount: 1,
      }
    : {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      };
  if (deviceId && deviceId.trim().length > 0) {
    audio.deviceId = { exact: deviceId };
  }
  return { audio };
}

/**
 * Starts recording. Call it from the press itself: the AudioContext is acquired/created and resumed before the first
 * await, so Safari/iOS unlocks it within the user gesture. Resolves once live audio begins (first non-zero sample or
 * safety timeout).
 */
export async function startRecording(options?: StartRecordingOptions): Promise<Recording> {
  const signal = options?.signal;
  const signalTimeoutMs = options?.signalTimeoutMs ?? SIGNAL_WAIT_MS;
  const onEnded = options?.onEnded;
  if (signal?.aborted) throw abortError();
  const g = globals();
  if (!g.isSecureContext) throw new MicError('insecure', 'Микрофон работает только по https или на самом ПК');
  if (!g.navigator?.mediaDevices?.getUserMedia) throw new MicError('unsupported', 'Этот браузер не умеет записывать звук');
  const Ctx = audioContext();
  const hasMediaRecorder = typeof g.MediaRecorder !== 'undefined';
  if (!Ctx && !hasMediaRecorder) throw new MicError('unsupported', 'Этот браузер не умеет записывать звук');

  const acquired = Ctx ? acquireEngine(Ctx) : null;
  let engine: AudioEngine | null = acquired?.engine ?? null;
  let reused = acquired?.reused ?? false;
  let engineOwned = engine !== null;

  const releaseOwned = () => {
    if (!engineOwned) return;
    engineOwned = false;
    releaseEngine(engine);
  };
  const disposeOwned = () => {
    if (!engineOwned) return;
    engineOwned = false;
    disposeEngine(engine);
    engine = null;
  };

  const mediaDevices = g.navigator.mediaDevices;
  let preferredDeviceId: string | null = null;
  if (isAndroid(g.navigator) && typeof mediaDevices.enumerateDevices === 'function') {
    try {
      const devices = await raceAbort(mediaDevices.enumerateDevices(), signal);
      preferredDeviceId = pickAndroidBuiltInMic(devices);
    } catch {
      if (signal?.aborted) {
        releaseOwned();
        throw abortError();
      }
      preferredDeviceId = null;
    }
  }

  const openStream = (deviceId?: string | null): Promise<MediaStream> =>
    raceAbort(
      mediaDevices.getUserMedia(audioConstraints(g.navigator, deviceId)),
      signal,
      (late) => {
        for (const t of late.getTracks()) t.stop();
      },
    );

  let stream: MediaStream;
  try {
    if (preferredDeviceId) {
      try {
        stream = await openStream(preferredDeviceId);
      } catch (e) {
        const name = (e as { name?: string } | null)?.name ?? '';
        if (signal?.aborted || (name !== 'OverconstrainedError' && name !== 'NotFoundError')) {
          throw e;
        }
        stream = await openStream();
      }
    } else {
      stream = await openStream();
    }
  } catch (e) {
    releaseOwned();
    if (signal?.aborted) throw abortError();
    throw micError(e);
  }

  const stopStream = () => {
    for (const t of stream.getTracks()) t.stop();
  };

  const tryWorkletWithEngine = async (
    eng: AudioEngine,
  ): Promise<{ ok: true; rec: Recording } | { ok: false; resumed: boolean; broken: boolean }> => {
    const resumed = await resumeEngine(eng, signal);
    if (!resumed) return { ok: false, resumed: false, broken: true };
    const canWorklet = await raceAbort(eng.worklet, signal);
    if (!canWorklet) return { ok: false, resumed: true, broken: eng.workletFailed };
    const workletRec = await tryStartWorklet(eng.ctx, stream, signalTimeoutMs, releaseOwned, signal, onEnded);
    if (workletRec) return { ok: true, rec: workletRec };
    return { ok: false, resumed: true, broken: true };
  };

  let resumed = false;
  try {
    if (engine) {
      let attempt = await tryWorkletWithEngine(engine);
      if (attempt.ok) return attempt.rec;
      resumed = attempt.resumed;

      if (reused && attempt.broken && Ctx) {
        // Reused AudioContext failed (closed, resume timeout/error, worklet or graph error): close and recreate fresh.
        disposeOwned();
        engine = createEngine(Ctx, true);
        engineOwned = engine !== null;
        reused = false;
        resumed = false;
        if (engine) {
          attempt = await tryWorkletWithEngine(engine);
          if (attempt.ok) return attempt.rec;
          resumed = attempt.resumed;
        }
      }

      if (engine && attempt.broken) {
        if (!resumed || engine.ctx.state !== 'running') {
          disposeOwned();
          resumed = false;
        } else {
          // Keep the running context for MediaRecorder's AnalyserNode, but close it on stop/cancel instead of caching.
          unpoolEngine(engine);
        }
      }
    }
  } catch (e) {
    stopStream();
    releaseOwned();
    throw e;
  }

  return startMediaRecorder(engine, resumed, stream, signalTimeoutMs, releaseOwned, signal, onEnded);
}

/**
 * The recording → WAV 16 kHz mono (≈ 32 KB a second). Used for MediaRecorder fallback recordings; Safari may refuse a
 * 16 kHz context — the next rate that works is taken; a recording the browser cannot decode, or a WAV over the
 * server's limit, goes as it was recorded.
 */
export async function toWav(blob: Blob): Promise<Blob> {
  if (blob.type === 'audio/wav' && blob.size <= VOICE_AUDIO_BYTES_MAX) return blob;
  const g = globals();
  const Ctx = g.OfflineAudioContext ?? g.webkitOfflineAudioContext;
  if (!Ctx) return blob;
  let ctx: OfflineAudioContext | null = null;
  for (const rate of [16000, 22050, 24000, 44100, 48000]) {
    try {
      ctx = new Ctx(1, 1, rate);
      break;
    } catch {
      ctx = null;
    }
  }
  if (!ctx) return blob;
  try {
    const audio = await ctx.decodeAudioData(await blob.arrayBuffer());
    const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
    const wav = new Blob([encodeWav(mixDown(channels), audio.sampleRate)], { type: 'audio/wav' });
    return wav.size <= VOICE_AUDIO_BYTES_MAX ? wav : blob;
  } catch {
    return blob;
  }
}
