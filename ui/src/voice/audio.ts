/**
 * Sound for the voice input (T-105, T-315) as plain numbers, no browser objects: the tests run them under node.
 * WAV 16-bit mono at 16 kHz is what every model of OpenRouter's speech to text (and Codex/ChatGPT) takes; the bars of
 * the wave are the loudness of each frame on a decibel scale (speech sits between −45 and −15 dB).
 */

/** Target sample rate for direct PCM → WAV capture (≈ 32 KB/s mono 16-bit). */
export const TARGET_SAMPLE_RATE = 16000;

/** Size of a canonical RIFF/WAVE PCM header in bytes. */
export const WAV_HEADER_BYTES = 44;

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** The channels of a recording → one, their mean. */
export function mixDown(channels: readonly Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0];
  const n = Math.min(...channels.map((c) => c.length));
  const out = new Float32Array(n);
  for (const c of channels) for (let i = 0; i < n; i++) out[i] += c[i] / channels.length;
  return out;
}

/** True when a PCM frame carries at least one non-zero finite sample (Safari/CoreAudio warmup emits pure zeros). */
export function hasSignal(frame: Float32Array): boolean {
  for (let i = 0; i < frame.length; i++) {
    const s = frame[i];
    if (s !== 0 && Number.isFinite(s)) return true;
  }
  return false;
}

function floatToInt16(sample: number): number {
  const s = Math.max(-1, Math.min(1, sample));
  return (s < 0 ? s * 0x8000 : s * 0x7fff) | 0;
}

function writeWavHeader(v: DataView, dataBytes: number, rate: number): void {
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i));
  };
  text(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  v.setUint32(16, 16, true); // the size of this part
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // one channel
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); // bytes a second
  v.setUint16(32, 2, true); // bytes a sample
  v.setUint16(34, 16, true); // bits a sample
  text(36, 'data');
  v.setUint32(40, dataBytes, true);
}

/** 16-bit PCM WAV of `samples` (−1…1, clipped) at `rate` Hz, one channel. */
export function encodeWav(samples: Float32Array, rate: number): ArrayBuffer {
  const bytes = samples.length * 2;
  const buf = new ArrayBuffer(WAV_HEADER_BYTES + bytes);
  const v = new DataView(buf);
  writeWavHeader(v, bytes, rate);
  for (let i = 0; i < samples.length; i++) {
    v.setInt16(WAV_HEADER_BYTES + i * 2, floatToInt16(samples[i]), true);
  }
  return buf;
}

/** 16-bit mono WAV of already-quantized PCM chunks at `rate` Hz, optionally capped to `maxBytes`. */
export function encodeWavPcm16(chunks: readonly Int16Array[], rate: number, maxBytes?: number): ArrayBuffer {
  let total = 0;
  for (const c of chunks) total += c.length;
  if (maxBytes !== undefined) {
    const limit = Math.max(0, Math.floor((maxBytes - WAV_HEADER_BYTES) / 2));
    if (total > limit) total = limit;
  }
  const bytes = total * 2;
  const buf = new ArrayBuffer(WAV_HEADER_BYTES + bytes);
  const v = new DataView(buf);
  writeWavHeader(v, bytes, rate);
  if (total === 0) return buf;
  if (LITTLE_ENDIAN) {
    const dst = new Int16Array(buf, WAV_HEADER_BYTES, total);
    let at = 0;
    for (const c of chunks) {
      const take = Math.min(c.length, total - at);
      if (take <= 0) break;
      dst.set(take === c.length ? c : c.subarray(0, take), at);
      at += take;
    }
  } else {
    let at = 0;
    for (const c of chunks) {
      const take = Math.min(c.length, total - at);
      if (take <= 0) break;
      for (let i = 0; i < take; i++) v.setInt16(WAV_HEADER_BYTES + (at + i) * 2, c[i], true);
      at += take;
    }
  }
  return buf;
}

export interface PcmStreamOptions {
  /** Sample rate of incoming Float32 chunks (e.g. AudioContext.sampleRate: 48000 or 44100). */
  inputRate: number;
  /** Output WAV sample rate (defaults to TARGET_SAMPLE_RATE = 16000). */
  targetRate?: number;
  /** Maximum resulting WAV size in bytes (including the 44-byte header); samples beyond it are ignored. */
  maxBytes?: number;
}

export interface PcmStream {
  /** Resamples a mono Float32 chunk into 16-bit target-rate PCM and stores it (up to maxBytes). */
  push(chunk: Float32Array): void;
  /** Target output sample rate (Hz). */
  readonly sampleRate: number;
  /** Output samples stored so far (excluding any uncommitted fractional tail). */
  readonly samples: number;
  /** True once the maxBytes cap has been reached. */
  readonly full: boolean;
  /** Returns committed Int16 samples in `[startSample, endSample)` without mutating resampler state. */
  readPcm(startSample: number, endSample: number): Int16Array;
  /** Encodes committed samples `[startSample, endSample)` into a standalone 16-bit mono WAV without flushing the tail. */
  sliceWav(startSample: number, endSample: number): ArrayBuffer;
  /** Encodes the accumulated PCM (plus any trailing fractional sample) into a 16-bit mono WAV buffer. */
  toWav(): ArrayBuffer;
}

/**
 * Streaming mono resampler + 16-bit PCM accumulator (T-315): converts hardware-rate Float32 chunks (e.g. 48/44.1 kHz)
 * into 16 kHz Int16 chunks incrementally so 5 minutes of speech keeps ~9.6 MB in RAM instead of ~58 MB.
 * Downsampling uses exact fractional area-averaging (box filter) for chunk-boundary invariance and basic anti-aliasing;
 * upsampling uses continuous linear interpolation across chunks.
 */
export function createPcmStream(options: PcmStreamOptions): PcmStream {
  const targetRate = options.targetRate && options.targetRate > 0 ? Math.round(options.targetRate) : TARGET_SAMPLE_RATE;
  const inputRate = options.inputRate > 0 && Number.isFinite(options.inputRate) ? options.inputRate : targetRate;
  const maxSamples = options.maxBytes !== undefined ? Math.max(0, Math.floor((options.maxBytes - WAV_HEADER_BYTES) / 2)) : Infinity;
  const ratio = inputRate / targetRate;
  const chunks: Int16Array[] = [];
  const chunkStarts: number[] = [];
  let total = 0;

  const appendChunk = (c: Int16Array): void => {
    if (c.length === 0) return;
    chunkStarts.push(total);
    chunks.push(c);
    total += c.length;
  };

  // Downsampling state (inputRate > targetRate): area accumulator and remaining input width for the current output sample.
  let acc = 0;
  let rem = ratio;

  // Upsampling state (inputRate < targetRate): fractional position relative to current chunk and previous edge sample.
  let pos = 0;
  let prev = 0;
  let hasPrev = false;

  const push = (chunk: Float32Array): void => {
    const room = maxSamples - total;
    if (room <= 0 || chunk.length === 0) return;

    if (inputRate === targetRate) {
      const take = Math.min(chunk.length, room);
      const out = new Int16Array(take);
      for (let i = 0; i < take; i++) out[i] = floatToInt16(chunk[i]);
      appendChunk(out);
      return;
    }

    if (inputRate > targetRate) {
      const cap = Math.min(room, Math.ceil((chunk.length + 1) / ratio) + 1);
      const out = new Int16Array(cap);
      let written = 0;
      for (let i = 0; i < chunk.length && written < room; i++) {
        const s = chunk[i];
        let w = 1;
        while (w > 1e-12 && written < room) {
          if (w < rem) {
            acc += s * w;
            rem -= w;
            w = 0;
          } else {
            acc += s * rem;
            w -= rem;
            out[written++] = floatToInt16(acc / ratio);
            acc = 0;
            rem = ratio;
          }
        }
      }
      if (written > 0) {
        appendChunk(written === out.length ? out : out.subarray(0, written));
      }
      return;
    }

    // Upsampling (inputRate < targetRate): linear interpolation continuous across chunk boundaries.
    const cap = Math.min(room, Math.ceil((chunk.length + 1) / ratio) + 2);
    const out = new Int16Array(cap);
    let written = 0;
    const last = chunk.length - 1;
    while (pos <= last && written < room) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = idx < 0 ? prev : chunk[idx];
      const b = frac === 0 ? a : idx + 1 <= last ? chunk[idx + 1] : a;
      out[written++] = floatToInt16(a + (b - a) * frac);
      pos += ratio;
    }
    prev = chunk[last];
    hasPrev = true;
    pos -= chunk.length;
    if (written > 0) {
      appendChunk(written === out.length ? out : out.subarray(0, written));
    }
  };

  const rangeChunks = (startSample: number, endSample: number): { slices: Int16Array[]; length: number } => {
    const s = Math.max(0, Math.min(total, Math.floor(startSample)));
    const e = Math.max(s, Math.min(total, Math.floor(endSample)));
    if (e <= s || chunks.length === 0) return { slices: [], length: 0 };
    // Binary search for the chunk holding sample `s`.
    let lo = 0;
    let hi = chunkStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (chunkStarts[mid] <= s) lo = mid;
      else hi = mid - 1;
    }
    const slices: Int16Array[] = [];
    for (let i = lo; i < chunks.length; i++) {
      const cStart = chunkStarts[i];
      if (cStart >= e) break;
      const c = chunks[i];
      const from = Math.max(0, s - cStart);
      const to = Math.min(c.length, e - cStart);
      if (to > from) slices.push(from === 0 && to === c.length ? c : c.subarray(from, to));
    }
    return { slices, length: e - s };
  };

  const readPcm = (startSample: number, endSample: number): Int16Array => {
    const { slices, length } = rangeChunks(startSample, endSample);
    if (length === 0) return new Int16Array(0);
    if (slices.length === 1) return slices[0].slice();
    const out = new Int16Array(length);
    let at = 0;
    for (const part of slices) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  };

  const sliceWav = (startSample: number, endSample: number): ArrayBuffer => {
    const { slices } = rangeChunks(startSample, endSample);
    return encodeWavPcm16(slices, targetRate);
  };

  const toWav = (): ArrayBuffer => {
    const room = maxSamples - total;
    if (room > 0 && inputRate > targetRate) {
      const used = ratio - rem;
      if (used > 1e-6) {
        const tail = new Int16Array([floatToInt16(acc / used)]);
        return encodeWavPcm16([...chunks, tail], targetRate, options.maxBytes);
      }
    } else if (room > 0 && inputRate < targetRate && hasPrev && pos < 0) {
      const tail: number[] = [];
      let p = pos;
      while (p < 0 && tail.length < room) {
        tail.push(floatToInt16(prev));
        p += ratio;
      }
      if (tail.length > 0) {
        return encodeWavPcm16([...chunks, Int16Array.from(tail)], targetRate, options.maxBytes);
      }
    }
    return encodeWavPcm16(chunks, targetRate, options.maxBytes);
  };

  return {
    push,
    get sampleRate() {
      return targetRate;
    },
    get samples() {
      return total;
    },
    get full() {
      return total >= maxSamples;
    },
    readPcm,
    sliceWav,
    toWav,
  };
}

/** Number of 16-bit mono PCM samples stored in a canonical WAV buffer. */
export function wavSampleCount(wav: ArrayBuffer): number {
  if (wav.byteLength <= WAV_HEADER_BYTES) return 0;
  return Math.floor((wav.byteLength - WAV_HEADER_BYTES) / 2);
}

/** Extracts sample range `[startSample, endSample)` from a canonical 16-bit mono WAV into a new standalone WAV. */
export function sliceWavBuffer(fullWav: ArrayBuffer, startSample: number, endSample?: number, sampleRate = TARGET_SAMPLE_RATE): ArrayBuffer {
  const view = new DataView(fullWav);
  const rate = fullWav.byteLength >= WAV_HEADER_BYTES ? view.getUint32(24, true) || sampleRate : sampleRate;
  const total = wavSampleCount(fullWav);
  const s = Math.max(0, Math.min(total, Math.floor(startSample)));
  const e = endSample === undefined ? total : Math.max(s, Math.min(total, Math.floor(endSample)));
  const count = e - s;
  const dataBytes = count * 2;
  const out = new ArrayBuffer(WAV_HEADER_BYTES + dataBytes);
  const outView = new DataView(out);
  writeWavHeader(outView, dataBytes, rate);
  if (count > 0) {
    new Uint8Array(out, WAV_HEADER_BYTES, dataBytes).set(new Uint8Array(fullWav, WAV_HEADER_BYTES + s * 2, dataBytes));
  }
  return out;
}

/** Returns Int16 PCM view copied from a canonical 16-bit mono WAV (safe regardless of byte alignment). */
export function wavPcm16(wav: ArrayBuffer): Int16Array {
  const count = wavSampleCount(wav);
  if (count === 0) return new Int16Array(0);
  if (LITTLE_ENDIAN) {
    const out = new Int16Array(count);
    new Uint8Array(out.buffer).set(new Uint8Array(wav, WAV_HEADER_BYTES, count * 2));
    return out;
  }
  const view = new DataView(wav);
  const out = new Int16Array(count);
  for (let i = 0; i < count; i++) out[i] = view.getInt16(WAV_HEADER_BYTES + i * 2, true);
  return out;
}

/**
 * Conservative speech-presence check on 16-bit mono PCM: returns `false` only for near-digital silence
 * (peak < −50 dBFS AND max 10 ms RMS < −58 dBFS) so even quiet syllables stay classified as possible speech.
 */
export function pcmHasPossibleSpeech(samples: Int16Array, sampleRate = TARGET_SAMPLE_RATE): boolean {
  if (samples.length === 0) return false;
  const peakLimit = 10 ** (-50 / 20) * 32768;
  const rmsLimitDb = -58;
  const win = Math.max(1, Math.round(sampleRate * 0.01));
  let maxAbs = 0;
  for (let i = 0; i < samples.length; i += win) {
    const end = Math.min(samples.length, i + win);
    let sum = 0;
    for (let j = i; j < end; j++) {
      const s = samples[j];
      const a = Math.abs(s);
      if (a > maxAbs) maxAbs = a;
      const f = s / 32768;
      sum += f * f;
    }
    if (maxAbs >= peakLimit) return true;
    const rms = Math.sqrt(sum / (end - i));
    if (rms > 1e-9 && 20 * Math.log10(rms) >= rmsLimitDb) return true;
  }
  return false;
}

/** Minimum bar height in pixels (silence baseline); live bars span [WAVE_BAR_MIN_PX, canvasHeight]. */
export const WAVE_BAR_MIN_PX = 3;

/** Interval (ms) between scrolling committed bars in the voice wave. */
export const WAVE_TICK_MS = 70;

/** Decibel floor mapped to 0 (silence and quiet room noise stay at the 3 px baseline). */
const LEVEL_MIN_DB = -60;
/** Decibel ceiling mapped to 1 (matches speech peak range −45…−15 dB without amplifying PCM capture). */
const LEVEL_MAX_DB = -15;

/** The loudness of a frame for the bar: −60 dB and below → 0, −15 dB and above → 1. */
export function levelOf(frame: Float32Array): number {
  if (!frame.length) return 0;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < frame.length; i++) {
    const s = frame[i];
    if (!Number.isFinite(s)) continue;
    sum += s * s;
    count++;
  }
  if (!count) return 0;
  const rms = Math.sqrt(sum / count);
  if (rms <= 1e-9) return 0;
  const db = 20 * Math.log10(rms);
  return Math.max(0, Math.min(1, (db - LEVEL_MIN_DB) / (LEVEL_MAX_DB - LEVEL_MIN_DB)));
}

/**
 * Pure scrolling state of the voice wave (T-330): keeps committed 70 ms bars in `bars` and renders the active window's
 * running peak immediately in the rightmost slot (`livePeak`) on every animation frame instead of hiding it until the
 * next 70 ms tick.
 */
export interface WaveState {
  bars: number[];
  livePeak: number | null;
  lastTick: number | null;
}

export function createWaveState(): WaveState {
  return { bars: [], livePeak: null, lastTick: null };
}

export function resetWave(state: WaveState): void {
  state.bars.length = 0;
  state.livePeak = null;
  state.lastTick = null;
}

/** Advances the live wave for one animation frame; updates the active rightmost slot immediately and shifts every `tickMs`. */
export function stepWave(state: WaveState, nowMs: number, level: number, maxSlots: number, tickMs = WAVE_TICK_MS): void {
  const cur = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
  if (state.lastTick === null || state.livePeak === null) {
    state.lastTick = nowMs;
    state.livePeak = cur;
    return;
  }
  if (nowMs < state.lastTick) {
    state.lastTick = nowMs;
    state.livePeak = Math.max(state.livePeak, cur);
    return;
  }
  if (nowMs - state.lastTick >= tickMs) {
    state.bars.push(state.livePeak);
    if (maxSlots > 0) {
      const maxHistory = Math.max(0, maxSlots - 1);
      if (state.bars.length > maxHistory) state.bars.splice(0, state.bars.length - maxHistory);
    }
    state.livePeak = cur;
    state.lastTick = nowMs;
    return;
  }
  state.livePeak = Math.max(state.livePeak, cur);
}

/** Commits the in-progress rightmost bar when recording stops so the frozen wave keeps every bar in place. */
export function freezeWave(state: WaveState, maxSlots = 0): void {
  if (state.livePeak !== null) {
    state.bars.push(state.livePeak);
    if (maxSlots > 0 && state.bars.length > maxSlots) {
      state.bars.splice(0, state.bars.length - maxSlots);
    }
  }
  state.livePeak = null;
  state.lastTick = null;
}

/** Level (0…1) of slot `slotIndex` out of `totalSlots` (left to right), or `undefined` for an unreached dot. */
export function waveSlotValue(state: WaveState, slotIndex: number, totalSlots: number): number | undefined {
  if (slotIndex < 0 || slotIndex >= totalSlots) return undefined;
  if (state.livePeak !== null) {
    if (slotIndex === totalSlots - 1) return state.livePeak;
    return state.bars[state.bars.length - (totalSlots - 1) + slotIndex];
  }
  return state.bars[state.bars.length - totalSlots + slotIndex];
}

/**
 * Pixel height of a wave bar: maps 0 strictly to `minHeight` (3 px silence baseline) and (0…1] linearly across the
 * remaining vertical span so quiet speech above −60 dB lifts visibly off the baseline without clipping into a dead zone.
 */
export function waveBarHeight(level: number, canvasHeight: number, minHeight = WAVE_BAR_MIN_PX): number {
  if (canvasHeight <= 0) return 0;
  const floor = Math.min(minHeight, canvasHeight);
  if (!Number.isFinite(level) || level <= 0) return floor;
  const clamped = Math.min(1, level);
  return Math.min(canvasHeight, Math.round(floor + clamped * (canvasHeight - floor)));
}

/** The time of the recording: «0:07», «1:42». */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** The words of the recording after what the field holds: a space between them unless the text ends in one. */
export function joinWords(text: string, words: string): string {
  if (!words) return text;
  if (!text) return words;
  return /\s$/.test(text) ? `${text}${words}` : `${text} ${words}`;
}
