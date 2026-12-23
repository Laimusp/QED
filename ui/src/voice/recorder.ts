/**
 * The microphone of the voice input (T-105, T-315, T-330, T-340):
 * - Opens `getUserMedia` with echoCancellation, noiseSuppression and autoGainControl disabled on Chrome, Firefox and
 *   mobile browsers; on desktop macOS Safari uses standard `echoCancellation: true` to work around WebKit bug 320452
 *   (unconditional CoreAudio VPIO prewarm + 3 s deallocateStoredVPIOUnit interrupting HALOutput mid-dictation).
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

async function awaitResumeOnce(p: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw abortError();
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => done(abortError());
    const timer = setTimeout(() => done(), RESUME_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    p.then(
      () => done(),
      () => done(),
    );
  });
}

async function resumeContext(ctx: AudioContext, initialResume: Promise<void> | null, signal?: AbortSignal): Promise<boolean> {
  const state = (): AudioContextState => ctx.state;
  if (signal?.aborted) throw abortError();
  if (state() === 'running') return true;
  if (state() === 'closed') return false;
  if (initialResume) await awaitResumeOnce(initialResume, signal);
  if (signal?.aborted) throw abortError();
  if (state() === 'running') return true;
  if (state() === 'closed') return false;
  await awaitResumeOnce(ctx.resume(), signal);
  if (signal?.aborted) throw abortError();
  return state() === 'running';
}

async function tryStartWorklet(ctx: AudioContext, stream: MediaStream, signalTimeoutMs: number, signal?: AbortSignal): Promise<Recording | null> {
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
  const dataListeners = new Set<() => void>();

  const release = () => {
    if (ended) return;
    ended = true;
    dataListeners.clear();
    const done = flushDone;
    flushDone = null;
    done?.();
    disconnectGraph();
    for (const t of stream.getTracks()) t.stop();
    void ctx.close().catch(() => {});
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
  ctx: AudioContext | null,
  resumed: boolean,
  stream: MediaStream,
  signalTimeoutMs: number,
  signal?: AbortSignal,
): Promise<Recording> {
  const g = globals();
  const stopAll = () => {
    for (const t of stream.getTracks()) t.stop();
    void ctx?.close().catch(() => {});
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
      analyser = null;
    }
  }
  let ended = false;
  const release = () => {
    if (ended) return;
    ended = true;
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
    void ctx?.close().catch(() => {});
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

  const t0 = performance.now();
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

/**
 * Desktop macOS Safari (excluding iPhone, iPad desktop UA with touch, and non-Safari browsers on Mac).
 * Affected by WebKit bug 320452: GPUConnectionToWebProcess prewarms a VPIO unit unconditionally on macOS capture
 * start, interrupting `echoCancellation: false` capture both on start and 3 s later on `deallocateStoredVPIOUnit`.
 */
export function isMacSafari(env?: RecorderEnv | null): boolean {
  const ua = env?.userAgent ?? '';
  if (!ua) return false;
  return deviceOs({ ua, touch: env?.maxTouchPoints ?? 0 }) === 'Mac' && deviceBrowser(ua) === 'Safari';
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

/** `getUserMedia` constraints: standard echo cancellation on desktop macOS Safari; raw mono capture elsewhere. */
export function audioConstraints(env?: RecorderEnv | null, deviceId?: string | null): MediaStreamConstraints {
  const audio: MediaTrackConstraints = isMacSafari(env)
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
 * Starts recording. Call it from the press itself: the AudioContext is made and resumed before the first await, so
 * Safari/iOS unlocks it within the user gesture. Resolves once live audio begins (first non-zero sample or safety
 * timeout).
 */
export async function startRecording(options?: StartRecordingOptions): Promise<Recording> {
  const signal = options?.signal;
  const signalTimeoutMs = options?.signalTimeoutMs ?? SIGNAL_WAIT_MS;
  if (signal?.aborted) throw abortError();
  const g = globals();
  if (!g.isSecureContext) throw new MicError('insecure', 'Микрофон работает только по https или на самом ПК');
  if (!g.navigator?.mediaDevices?.getUserMedia) throw new MicError('unsupported', 'Этот браузер не умеет записывать звук');
  const Ctx = audioContext();
  const hasMediaRecorder = typeof g.MediaRecorder !== 'undefined';
  if (!Ctx && !hasMediaRecorder) throw new MicError('unsupported', 'Этот браузер не умеет записывать звук');

  let ctx: AudioContext | null = null;
  try {
    ctx = Ctx ? new Ctx() : null;
  } catch {
    ctx = null;
  }
  let initialResume: Promise<void> | null = null;
  if (ctx && ctx.state === 'suspended') {
    initialResume = ctx.resume().then(
      () => {
        initialResume = null;
      },
      () => {
        initialResume = null;
      },
    );
  }
  const workletReady = ctx ? loadWorkletModule(ctx) : Promise.resolve(false);

  const mediaDevices = g.navigator.mediaDevices;
  let preferredDeviceId: string | null = null;
  if (isAndroid(g.navigator) && typeof mediaDevices.enumerateDevices === 'function') {
    try {
      const devices = await raceAbort(mediaDevices.enumerateDevices(), signal);
      preferredDeviceId = pickAndroidBuiltInMic(devices);
    } catch {
      if (signal?.aborted) {
        void ctx?.close().catch(() => {});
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
    void ctx?.close().catch(() => {});
    if (signal?.aborted) throw abortError();
    throw micError(e);
  }

  const stopAll = () => {
    for (const t of stream.getTracks()) t.stop();
    void ctx?.close().catch(() => {});
  };

  let resumed = false;
  if (ctx) {
    try {
      resumed = await resumeContext(ctx, initialResume, signal);
    } catch (e) {
      stopAll();
      throw e;
    }
  }

  let canWorklet = false;
  if (ctx && resumed) {
    try {
      canWorklet = await raceAbort(workletReady, signal);
    } catch (e) {
      stopAll();
      throw e;
    }
  }

  if (ctx && resumed && canWorklet) {
    const workletRec = await tryStartWorklet(ctx, stream, signalTimeoutMs, signal);
    if (workletRec) return workletRec;
  }

  return startMediaRecorder(ctx, resumed, stream, signalTimeoutMs, signal);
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
