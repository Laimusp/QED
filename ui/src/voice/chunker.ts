/**
 * Streaming chunk boundary scheduler and adaptive pause detector for voice dictation (T-359, D-2026-12-23-T356).
 * Pure, browser-safe module — operates directly on 16 kHz Int16 PCM samples (not the rendered wave), no DOM/fetch.
 *
 * - Strict mode (`pauseSplit: false`): cuts non-overlapping contiguous chunks of exactly `seconds * sampleRate` samples
 *   regardless of silence, keeping boundaries queued in order without losing or re-splitting audio.
 * - Pause mode (`pauseSplit: true`): after `seconds * sampleRate` samples since the previous cut, waits for a quiet
 *   interval of at least `PAUSE_MIN_MS` (300 ms) relative to the estimated background noise and speech levels. Cuts
 *   inside the confirmed pause (midpoint) with zero overlap and zero dropped audio. In continuous speech or loud
 *   background noise with poor separation, keeps accumulating until a clear pause or stop.
 */
import { TARGET_SAMPLE_RATE, pcmHasPossibleSpeech, wavPcm16 } from './audio';

/** Energy analysis frame length (ms). */
export const PAUSE_WINDOW_MS = 10;
/** Minimum low-energy gap required to cut inside a pause (ms). */
export const PAUSE_MIN_MS = 300;
/** Minimum separation between estimated speech level and quiet threshold (dB). */
export const PAUSE_MIN_MARGIN_DB = 14;
/** Headroom above estimated background floor for the pause threshold (dB). */
const NOISE_HEADROOM_DB = 6;
/** Quiet-room baseline threshold ceiling (dBFS) when background is very quiet. */
const DEFAULT_PAUSE_DB = -40;
/** Minimum ceiling when moderate background hum requires raising the pause threshold (dBFS). */
const MAX_PAUSE_DB = -30;
/** Floor for pause threshold on very quiet speech (dBFS). */
const MIN_PAUSE_DB = -55;
/** Lower bound of histogram bins (dBFS). */
const DB_MIN = -90;
/** Upper bound of histogram bins (dBFS). */
const DB_MAX = 0;
/** Quiet-floor cumulative count (10 windows = 100 ms of quiet audio sets the background floor even in long speech). */
const FLOOR_WINDOWS = 10;
/** Windows above this level count toward the speech level distribution (dBFS). */
const SPEECH_BIN_MIN_DB = -50;
/** Minimum number of speech windows before estimating speech level (100 ms). */
const MIN_SPEECH_WINDOWS = 10;

export interface VoiceChunkerConfig {
  seconds: number;
  pauseSplit: boolean;
  sampleRate?: number;
}

export interface PcmReader {
  samples(): number;
  readPcm(startSample: number, endSample: number): Int16Array;
}

export interface VoiceChunkerStats {
  noiseFloorDb: number | null;
  speechDb: number | null;
  thresholdDb: number | null;
}

function dbToBin(db: number): number {
  const rounded = Math.round(db);
  if (rounded < DB_MIN) return 0;
  if (rounded > DB_MAX) return DB_MAX - DB_MIN;
  return rounded - DB_MIN;
}

function binToDb(bin: number): number {
  return bin + DB_MIN;
}

/** Checks whether a standalone canonical WAV may contain speech (conservative silence filter). */
export function wavHasPossibleSpeech(wav: ArrayBuffer, sampleRate = TARGET_SAMPLE_RATE): boolean {
  return pcmHasPossibleSpeech(wavPcm16(wav), sampleRate);
}

/** Streaming boundary finder shared by live AudioWorklet capture and deterministic unit tests. */
export function createVoiceChunker(config: VoiceChunkerConfig) {
  const sampleRate = config.sampleRate && config.sampleRate > 0 ? Math.round(config.sampleRate) : TARGET_SAMPLE_RATE;
  const targetSamples = Math.max(1, Math.round(config.seconds * sampleRate));
  const winSamples = Math.max(1, Math.round((sampleRate * PAUSE_WINDOW_MS) / 1000));
  const minPauseWindows = Math.max(1, Math.round(PAUSE_MIN_MS / PAUSE_WINDOW_MS));

  /** Per-10ms-window RMS levels in dBFS (indexed by window number from sample 0). */
  const windowDb: number[] = [];
  /** Compact O(1) histogram of integer dB bins [-90..0] for floor & speech estimation. */
  const hist = new Uint32Array(DB_MAX - DB_MIN + 1);
  let totalWindows = 0;
  let speechWindows = 0;
  let analyzedSamples = 0;

  const analyze = (source: PcmReader): void => {
    if (!config.pauseSplit) {
      analyzedSamples = source.samples();
      return;
    }
    const available = source.samples();
    const usable = available - ((available - analyzedSamples) % winSamples);
    if (usable <= analyzedSamples) return;
    const pcm = source.readPcm(analyzedSamples, usable);
    for (let off = 0; off + winSamples <= pcm.length; off += winSamples) {
      let sum = 0;
      for (let i = off; i < off + winSamples; i++) {
        const s = pcm[i] / 32768;
        sum += s * s;
      }
      const rms = Math.sqrt(sum / winSamples);
      const db = rms <= 1e-9 ? DB_MIN : Math.max(DB_MIN, Math.min(DB_MAX, 20 * Math.log10(rms)));
      windowDb.push(db);
      const bin = dbToBin(db);
      hist[bin]++;
      totalWindows++;
      if (db >= SPEECH_BIN_MIN_DB) speechWindows++;
    }
    analyzedSamples = usable;
  };

  const stats = (): VoiceChunkerStats => {
    if (totalWindows < FLOOR_WINDOWS || speechWindows < MIN_SPEECH_WINDOWS) {
      return { noiseFloorDb: null, speechDb: null, thresholdDb: null };
    }
    // Estimate background floor from the quietest 100 ms seen so far so rare pauses in long speech still register.
    let floorCount = 0;
    let noiseFloorDb = DB_MIN;
    for (let b = 0; b < hist.length; b++) {
      floorCount += hist[b];
      if (floorCount >= FLOOR_WINDOWS) {
        noiseFloorDb = binToDb(b);
        break;
      }
    }
    // Estimate active speech level at the 85th percentile of windows above SPEECH_BIN_MIN_DB.
    const speechStartBin = dbToBin(SPEECH_BIN_MIN_DB);
    const speechTarget = Math.ceil(speechWindows * 0.85);
    let speechCount = 0;
    let speechDb = SPEECH_BIN_MIN_DB;
    for (let b = speechStartBin; b < hist.length; b++) {
      speechCount += hist[b];
      if (speechCount >= speechTarget) {
        speechDb = binToDb(b);
        break;
      }
    }
    const noiseCandidate = Math.min(MAX_PAUSE_DB, Math.max(DEFAULT_PAUSE_DB, noiseFloorDb + NOISE_HEADROOM_DB));
    const speechCeiling = speechDb - PAUSE_MIN_MARGIN_DB;
    if (speechCeiling < MIN_PAUSE_DB) {
      // Speech itself is too quiet relative to floor to place a reliable pause cut.
      return { noiseFloorDb, speechDb, thresholdDb: null };
    }
    const thresholdDb = Math.max(MIN_PAUSE_DB, Math.min(noiseCandidate, speechCeiling));
    if (speechDb - thresholdDb < PAUSE_MIN_MARGIN_DB || (thresholdDb <= noiseFloorDb + 1 && noiseFloorDb > MIN_PAUSE_DB)) {
      // Constant loud noise overlaps speech; wait for clearer separation or stop.
      return { noiseFloorDb, speechDb, thresholdDb: null };
    }
    return { noiseFloorDb, speechDb, thresholdDb };
  };

  /**
   * Finds a confirmed pause cut (midpoint sample) starting at or after `cursorSample + targetSamples`.
   * Requires speech energy between `cursorSample` and the pause start so pure leading/trailing silence is never cut.
   */
  const findPauseCut = (cursorSample: number, totalSamples: number, pickLatest: boolean): number | null => {
    const st = stats();
    if (st.thresholdDb === null || st.speechDb === null) return null;
    const threshold = st.thresholdDb;
    const speechMin = Math.max(-45, st.speechDb - 18);

    const startWin = Math.max(0, Math.floor(cursorSample / winSamples));
    const endWin = Math.min(windowDb.length, Math.floor(totalSamples / winSamples));
    const eligibleWin = Math.ceil((cursorSample + targetSamples) / winSamples);
    if (endWin - eligibleWin < minPauseWindows) return null;

    let sawSpeech = false;
    let runStart = -1;
    let latestCut: number | null = null;

    for (let w = startWin; w < endWin; w++) {
      const db = windowDb[w];
      if (db >= speechMin) {
        sawSpeech = true;
      }
      if (db <= threshold) {
        if (runStart < 0) runStart = w;
        const eligibleStart = Math.max(runStart, eligibleWin);
        const runLen = w - eligibleStart + 1;
        // Consider quiet intervals spanning past eligibleWin (even if they started slightly earlier).
        if (!pickLatest && sawSpeech && runLen >= minPauseWindows) {
          const midWin = eligibleStart + Math.floor(runLen / 2);
          return Math.min(totalSamples, midWin * winSamples);
        }
      } else {
        if (runStart >= 0 && sawSpeech) {
          const eligibleStart = Math.max(runStart, eligibleWin);
          const runLen = w - eligibleStart;
          if (runLen >= minPauseWindows) {
            const midWin = eligibleStart + Math.floor(runLen / 2);
            latestCut = Math.min(totalSamples, midWin * winSamples);
          }
        }
        runStart = -1;
      }
    }
    if (runStart >= 0 && sawSpeech) {
      const eligibleStart = Math.max(runStart, eligibleWin);
      const runLen = endWin - eligibleStart;
      if (runLen >= minPauseWindows) {
        const midWin = eligibleStart + Math.floor(runLen / 2);
        latestCut = Math.min(totalSamples, midWin * winSamples);
      }
    }
    return latestCut;
  };

  /**
   * Computes next cut boundaries (sample offsets > `cursorSample`) ready to emit right now.
   * - Strict mode queues every completed `targetSamples` slice in order (caller caps inflight requests at 2).
   * - Pause mode emits at most one cut when a dispatch slot is free (`freeSlots > 0`), choosing the latest valid
   *   confirmed pause in the accumulated range when multiple pauses waited behind busy slots.
   */
  const nextCuts = (source: PcmReader, cursorSample: number, freeSlots: number, pickLatest = false): number[] => {
    analyze(source);
    const total = source.samples();
    if (!config.pauseSplit) {
      const cuts: number[] = [];
      let cur = cursorSample;
      while (total - cur >= targetSamples) {
        cur += targetSamples;
        cuts.push(cur);
      }
      return cuts;
    }
    if (freeSlots <= 0 || total - cursorSample < targetSamples) return [];
    const cut = findPauseCut(cursorSample, total, pickLatest);
    return cut !== null && cut > cursorSample ? [cut] : [];
  };

  return {
    sampleRate,
    targetSamples,
    minPauseWindows,
    analyze,
    stats,
    nextCuts,
  };
}
