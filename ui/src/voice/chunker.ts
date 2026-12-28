/**
 * Streaming chunk boundary scheduler, adaptive pause detector and speech classifier for voice dictation (T-359, T-388).
 * Pure, browser-safe module — operates directly on 16 kHz Int16 PCM samples (not the rendered wave), no DOM/fetch.
 *
 * - Strict mode (`pauseSplit: false`): cuts non-overlapping contiguous chunks of exactly `seconds * sampleRate` samples
 *   regardless of silence, while still tracking 10 ms RMS levels to classify speech vs. room noise / short clicks.
 * - Pause mode (`pauseSplit: true`): after `seconds * sampleRate` samples since the previous cut, waits for a quiet
 *   interval of at least `PAUSE_MIN_MS` (300 ms) relative to the estimated background noise and speech levels. Cuts
 *   inside the confirmed pause (midpoint) with zero overlap and zero dropped audio. In continuous speech or loud
 *   background noise with poor separation, keeps accumulating until a clear pause or stop.
 */
import type { VoiceTailSkipReason } from '@shared/api';
import { TARGET_SAMPLE_RATE, pcmHasPossibleSpeech, wavPcm16 } from './audio';

/** Energy analysis frame length (ms). */
export const PAUSE_WINDOW_MS = 10;
/** Minimum low-energy gap required to cut inside a pause (ms). */
export const PAUSE_MIN_MS = 300;
/** Minimum contiguous duration above the adaptive speech threshold required to classify audio as speech (ms). */
export const SPEECH_MIN_RUN_MS = 60;
/** Minimum contiguous duration above the adaptive speech threshold required for an intermediate pause cut (ms; T-411). */
export const PAUSE_CUT_MIN_SPEECH_RUN_MS = 120;
/** Minimum cumulative active duration above the adaptive speech threshold required for an intermediate pause cut (ms; T-411). */
export const PAUSE_CUT_MIN_SPEECH_ACTIVE_MS = 200;
/** Minimum separation between estimated speech level and quiet threshold (dB). */
export const PAUSE_MIN_MARGIN_DB = 14;
/** Headroom above estimated background floor for the pause threshold (dB). */
const NOISE_HEADROOM_DB = 6;
/** Headroom above estimated background floor for adaptive speech detection (dB). */
const SPEECH_NOISE_MARGIN_DB = 8;
/** Minimum margin above the chunker's pause threshold so audio inside a pause never registers as speech (dB). */
const SPEECH_PAUSE_MARGIN_DB = 2;
/** Absolute RMS floor for adaptive speech detection (dBFS). */
const SPEECH_ABS_FLOOR_DB = -52;
/** Relative margin below active speech when no quiet background pause has been observed yet (dB). */
const SPEECH_BELOW_VOICE_DB = 18;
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

/** Adaptive speech-presence summary for a sample range `[startSample, endSample)` (T-388). */
export interface VoiceSpeechCheck {
  hasSpeech: boolean;
  /** Why no speech was detected (absent when `hasSpeech` is true). */
  reason?: VoiceTailSkipReason;
  durationMs: number;
  /** Total duration of 10 ms windows above `thresholdDb` (ms). */
  activeMs: number;
  /** Longest contiguous run of 10 ms windows above `thresholdDb` (ms). */
  maxRunMs: number;
  /** Highest 10 ms window RMS level in the range (dBFS). */
  peakDb: number;
  /** Adaptive speech RMS threshold used for classification (dBFS). */
  thresholdDb: number;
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
  const minSpeechRunWindows = Math.max(1, Math.round(SPEECH_MIN_RUN_MS / PAUSE_WINDOW_MS));
  const minPauseCutRunWindows = Math.max(minSpeechRunWindows, Math.round(PAUSE_CUT_MIN_SPEECH_RUN_MS / PAUSE_WINDOW_MS));
  const minPauseCutActiveWindows = Math.max(minPauseCutRunWindows, Math.round(PAUSE_CUT_MIN_SPEECH_ACTIVE_MS / PAUSE_WINDOW_MS));

  /** Per-10ms-window RMS levels in dBFS (indexed by window number from sample 0). */
  const windowDb: number[] = [];
  /** Compact O(1) histogram of integer dB bins [-90..0] for floor & speech estimation. */
  const hist = new Uint32Array(DB_MAX - DB_MIN + 1);
  let totalWindows = 0;
  let speechWindows = 0;
  let analyzedSamples = 0;

  /** Always analyzes 10 ms RMS windows in both pause and strict modes so adaptive speech detection works everywhere. */
  const analyze = (source: PcmReader): void => {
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
    if (totalWindows < FLOOR_WINDOWS) {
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
    if (speechWindows < MIN_SPEECH_WINDOWS) {
      return { noiseFloorDb, speechDb: null, thresholdDb: null };
    }
    // Estimate active speech level at the 85th percentile of windows clearly above noise floor (when enough exist),
    // falling back to SPEECH_BIN_MIN_DB so continuous speech without quiet pauses still registers.
    const floorSpeechBin = dbToBin(Math.max(SPEECH_BIN_MIN_DB, noiseFloorDb + NOISE_HEADROOM_DB));
    let aboveFloorCount = 0;
    for (let b = floorSpeechBin; b < hist.length; b++) aboveFloorCount += hist[b];
    const useAboveFloor = aboveFloorCount >= MIN_SPEECH_WINDOWS;
    const speechStartBin = useAboveFloor ? floorSpeechBin : dbToBin(SPEECH_BIN_MIN_DB);
    const activeCount = useAboveFloor ? aboveFloorCount : speechWindows;
    const speechTarget = Math.ceil(activeCount * 0.85);
    let speechCount = 0;
    let speechDb = binToDb(speechStartBin);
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
   * Computes the adaptive RMS threshold (dBFS) separating sustained speech from room noise and pauses in this recording.
   * Always stays above the pause threshold / room floor when background is observed, while keeping continuous speech
   * without quiet pauses (dynamic range < 8 dB) classified relative to active voice level.
   */
  const speechThresholdDb = (st: VoiceChunkerStats): number => {
    if (st.thresholdDb !== null && st.speechDb !== null && st.noiseFloorDb !== null) {
      const floorBound = Math.max(SPEECH_ABS_FLOOR_DB, st.thresholdDb + SPEECH_PAUSE_MARGIN_DB, st.noiseFloorDb + SPEECH_NOISE_MARGIN_DB);
      return Math.min(st.speechDb - 10, floorBound);
    }
    if (st.speechDb !== null && st.noiseFloorDb !== null) {
      const dynamicRange = st.speechDb - st.noiseFloorDb;
      if (dynamicRange >= 8) {
        const margin = Math.min(SPEECH_NOISE_MARGIN_DB, Math.max(5, Math.round(dynamicRange * 0.45)));
        const floorBound = Math.max(SPEECH_ABS_FLOOR_DB, st.noiseFloorDb + margin);
        return Math.min(st.speechDb - 6, floorBound);
      }
      return Math.max(SPEECH_ABS_FLOOR_DB, st.speechDb - SPEECH_BELOW_VOICE_DB);
    }
    if (st.noiseFloorDb !== null) {
      return Math.max(SPEECH_BIN_MIN_DB, st.noiseFloorDb + SPEECH_NOISE_MARGIN_DB);
    }
    return SPEECH_BIN_MIN_DB;
  };

  /**
   * Classifies whether `[startSample, endSample)` contains sustained speech relative to this recording's background
   * noise and voice level (T-388). Rejects steady room hum, digital silence and brief screen-tap / button clicks
   * (< `SPEECH_MIN_RUN_MS` = 60 ms contiguous above the adaptive threshold).
   */
  const analyzeSpeech = (startSample: number, endSample: number): VoiceSpeechCheck => {
    const durationMs = Math.max(0, Math.round(((endSample - startSample) / sampleRate) * 1000));
    const st = stats();
    const thresh = speechThresholdDb(st);
    const startWin = Math.max(0, Math.floor(startSample / winSamples));
    const endWin = Math.min(windowDb.length, Math.floor(endSample / winSamples));
    if (endWin <= startWin) {
      return { hasSpeech: false, reason: 'silence', durationMs, activeMs: 0, maxRunMs: 0, peakDb: DB_MIN, thresholdDb: thresh };
    }
    let activeWindows = 0;
    let curRun = 0;
    let maxRun = 0;
    let peakDb = DB_MIN;
    for (let w = startWin; w < endWin; w++) {
      const db = windowDb[w];
      if (db > peakDb) peakDb = db;
      if (db >= thresh) {
        activeWindows++;
        curRun++;
        if (curRun > maxRun) maxRun = curRun;
      } else {
        curRun = 0;
      }
    }
    const activeMs = activeWindows * PAUSE_WINDOW_MS;
    const maxRunMs = maxRun * PAUSE_WINDOW_MS;
    const hasSpeech = maxRun >= minSpeechRunWindows;
    if (hasSpeech) {
      return { hasSpeech: true, durationMs, activeMs, maxRunMs, peakDb, thresholdDb: thresh };
    }
    let reason: VoiceTailSkipReason;
    if (activeWindows > 0 && (peakDb >= thresh + 4 || (st.noiseFloorDb !== null && peakDb >= st.noiseFloorDb + 10))) {
      reason = 'click';
    } else if (peakDb <= -58) {
      reason = 'silence';
    } else {
      reason = 'noise';
    }
    return { hasSpeech: false, reason, durationMs, activeMs, maxRunMs, peakDb, thresholdDb: thresh };
  };

  /**
   * Finds a confirmed pause cut (midpoint sample) starting at or after `cursorSample + targetSamples`.
   * Uses the same adaptive `speechThresholdDb(st)` as `analyzeSpeech` (always strictly above `thresholdDb`), and
   * requires stronger accumulated speech (`PAUSE_CUT_MIN_SPEECH_RUN_MS` contiguous or `PAUSE_CUT_MIN_SPEECH_ACTIVE_MS`
   * active with at least `SPEECH_MIN_RUN_MS` contiguous) so room noise, clicks, or brief breaths/rustles during long
   * thinking pauses never emit empty intermediate chunks (T-411). Uncut speech stays in the buffer until the next
   * phrase or stop (where `analyzeSpeech` retains the 60 ms threshold).
   */
  const findPauseCut = (cursorSample: number, totalSamples: number, pickLatest: boolean): number | null => {
    const st = stats();
    if (st.thresholdDb === null || st.speechDb === null) return null;
    const threshold = st.thresholdDb;
    const speechMin = speechThresholdDb(st);

    const startWin = Math.max(0, Math.floor(cursorSample / winSamples));
    const endWin = Math.min(windowDb.length, Math.floor(totalSamples / winSamples));
    const eligibleWin = Math.ceil((cursorSample + targetSamples) / winSamples);
    if (endWin - eligibleWin < minPauseWindows) return null;

    let sawSpeech = false;
    let speechRun = 0;
    let maxSpeechRun = 0;
    let activeSpeechWindows = 0;
    let runStart = -1;
    let latestCut: number | null = null;

    for (let w = startWin; w < endWin; w++) {
      const db = windowDb[w];
      if (db <= threshold) {
        speechRun = 0;
        if (runStart < 0) runStart = w;
        const eligibleStart = Math.max(runStart, eligibleWin);
        const runLen = w - eligibleStart + 1;
        // Consider quiet intervals spanning past eligibleWin (even if they started slightly earlier).
        if (!pickLatest && sawSpeech && runLen >= minPauseWindows) {
          const midWin = eligibleStart + Math.floor(runLen / 2);
          return Math.min(totalSamples, midWin * winSamples);
        }
        continue;
      }
      // Pause ended before window `w`: finalize using speech seen strictly before this pause.
      if (runStart >= 0 && sawSpeech) {
        const eligibleStart = Math.max(runStart, eligibleWin);
        const runLen = w - eligibleStart;
        if (runLen >= minPauseWindows) {
          const midWin = eligibleStart + Math.floor(runLen / 2);
          latestCut = Math.min(totalSamples, midWin * winSamples);
        }
      }
      runStart = -1;
      if (db >= speechMin) {
        activeSpeechWindows++;
        speechRun++;
        if (speechRun > maxSpeechRun) maxSpeechRun = speechRun;
        if (
          maxSpeechRun >= minPauseCutRunWindows ||
          (activeSpeechWindows >= minPauseCutActiveWindows && maxSpeechRun >= minSpeechRunWindows)
        ) {
          sawSpeech = true;
        }
      } else {
        speechRun = 0;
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
    analyzeSpeech,
    nextCuts,
  };
}
