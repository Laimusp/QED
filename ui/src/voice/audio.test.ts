import { describe, expect, it } from 'vitest';
import {
  TARGET_SAMPLE_RATE,
  WAV_HEADER_BYTES,
  WAVE_BAR_MIN_PX,
  WAVE_TICK_MS,
  clock,
  createPcmStream,
  createWaveState,
  encodeWav,
  encodeWavPcm16,
  freezeWave,
  hasSignal,
  joinWords,
  levelOf,
  mixDown,
  resetWave,
  stepWave,
  waveBarHeight,
  waveSlotValue,
} from './audio';

function readWav(buf: ArrayBuffer) {
  const v = new DataView(buf);
  const text = (at: number, n: number) => String.fromCharCode(...new Uint8Array(buf, at, n));
  const dataBytes = v.getUint32(40, true);
  const samples = new Int16Array(dataBytes / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = v.getInt16(WAV_HEADER_BYTES + i * 2, true);
  return {
    riff: text(0, 4),
    riffSize: v.getUint32(4, true),
    wave: text(8, 4),
    channels: v.getUint16(22, true),
    sampleRate: v.getUint32(24, true),
    byteRate: v.getUint32(28, true),
    bitsPerSample: v.getUint16(34, true),
    dataBytes,
    samples,
  };
}

describe('voice input sound', () => {
  it('encodes 16-bit mono WAV with a correct header', () => {
    const buf = encodeWav(new Float32Array([0, 1, -1, 2, 0.5]), 16000);
    const w = readWav(buf);
    expect(w.riff).toBe('RIFF');
    expect(w.wave).toBe('WAVE');
    expect(w.riffSize).toBe(36 + 10);
    expect(w.channels).toBe(1);
    expect(w.sampleRate).toBe(16000);
    expect(w.byteRate).toBe(32000);
    expect(w.dataBytes).toBe(10);
    expect([...w.samples]).toEqual([0, 32767, -32768, 32767, 16383]);
  });

  it('mixes channels down to their mean', () => {
    expect([...mixDown([new Float32Array([1, 0]), new Float32Array([0, 1, 1])])]).toEqual([0.5, 0.5]);
    const one = new Float32Array([0.25]);
    expect(mixDown([one])).toBe(one);
  });

  it('turns a frame into a bar 0…1 on a decibel scale (−60…−15 dB) without lifting silence', () => {
    expect(levelOf(new Float32Array(128))).toBe(0);
    expect(levelOf(new Float32Array(128).fill(1))).toBe(1);
    expect(levelOf(new Float32Array(128).fill(10 ** (-65 / 20)))).toBe(0); // −65 dB room noise → 0
    expect(levelOf(new Float32Array(128).fill(10 ** (-60 / 20)))).toBeCloseTo(0, 6); // −60 dB floor → 0 (float32 0.001 rounds slightly up)
    const veryQuiet = levelOf(new Float32Array(128).fill(10 ** (-56 / 20))); // −56 dB
    expect(veryQuiet).toBeCloseTo(4 / 45, 4);
    const quiet = levelOf(new Float32Array(128).fill(0.01)); // −40 dB
    expect(quiet).toBeCloseTo(20 / 45, 5);
    const speech = levelOf(new Float32Array(128).fill(10 ** (-32 / 20))); // −32 dB
    expect(speech).toBeCloseTo(28 / 45, 4);
    expect(levelOf(new Float32Array(128).fill(10 ** (-15 / 20)))).toBeCloseTo(1, 5); // −15 dB ceiling → 1
    expect(levelOf(new Float32Array(0))).toBe(0);
    // Non-finite samples do not poison the frame loudness.
    expect(levelOf(new Float32Array([Number.NaN, 0.01, Number.POSITIVE_INFINITY]))).toBeCloseTo(20 / 45, 5);
  });

  it('maps silence to 3 px baseline and lifts −56 dB visibly above baseline on both 32 px and 24 px waves', () => {
    const db = (val: number) => levelOf(new Float32Array(128).fill(10 ** (val / 20)));
    // Silence & noise at or below −60 dB stay strictly at the 3 px baseline.
    expect(waveBarHeight(0, 32)).toBe(WAVE_BAR_MIN_PX);
    expect(waveBarHeight(db(-70), 32)).toBe(WAVE_BAR_MIN_PX);
    expect(waveBarHeight(db(-60), 32)).toBe(WAVE_BAR_MIN_PX);
    expect(waveBarHeight(db(-60), 24)).toBe(WAVE_BAR_MIN_PX);
    // Quiet onset (−56 dB) is clearly above 3 px, not swallowed into the baseline.
    expect(waveBarHeight(db(-56), 32)).toBeGreaterThan(WAVE_BAR_MIN_PX);
    expect(waveBarHeight(db(-56), 32)).toBe(6);
    expect(waveBarHeight(db(-56), 24)).toBe(5);
    // Normal speech (−32 dB) is well below full scale, keeping headroom for louder speech.
    expect(waveBarHeight(db(-32), 32)).toBe(21);
    expect(waveBarHeight(db(-15), 32)).toBe(32);
    expect(waveBarHeight(1, 24)).toBe(24);
    expect(waveBarHeight(0.5, 0)).toBe(0);
  });

  it('renders the live rightmost peak on the first 60 Hz frame after start and after a pause, and freezes without shift', () => {
    const slots = 10;
    const frameMs = 1000 / 60;
    const speech = levelOf(new Float32Array(128).fill(10 ** (-32 / 20)));
    const quiet = levelOf(new Float32Array(128).fill(10 ** (-56 / 20)));
    const w = createWaveState();

    // Before live starts, every slot is an unreached dot.
    expect(waveSlotValue(w, slots - 1, slots)).toBeUndefined();

    // First syllable arrives on frame 0: visible immediately without waiting 70 ms.
    stepWave(w, 0, speech, slots, WAVE_TICK_MS);
    expect(waveSlotValue(w, slots - 1, slots)).toBeCloseTo(speech, 5);
    expect(waveBarHeight(waveSlotValue(w, slots - 1, slots)!, 32)).toBe(21);
    expect(waveSlotValue(w, slots - 2, slots)).toBeUndefined();

    // Advance into a silence pause past a 70 ms tick: rightmost slot settles to 0 (3 px baseline).
    let t = 0;
    for (let f = 1; f <= 10; f++) {
      t = f * frameMs;
      stepWave(w, t, 0, slots, WAVE_TICK_MS);
    }
    expect(waveSlotValue(w, slots - 1, slots)).toBe(0);
    expect(waveBarHeight(waveSlotValue(w, slots - 1, slots)!, 32)).toBe(WAVE_BAR_MIN_PX);

    // Push right up to a fresh tick so the next syllable starts immediately after a tick (worst case for the old 83 ms lag).
    const prevTick = w.lastTick;
    while (w.lastTick === prevTick) {
      t += frameMs;
      stepWave(w, t, 0, slots, WAVE_TICK_MS);
    }
    const tickAt = t;
    expect(waveSlotValue(w, slots - 1, slots)).toBe(0);

    // Speech resumes on the very next 60 Hz frame (+16.7 ms): must show immediately, not 83 ms later.
    t = tickAt + frameMs;
    stepWave(w, t, speech, slots, WAVE_TICK_MS);
    expect(t - tickAt).toBeLessThan(20);
    expect(waveSlotValue(w, slots - 1, slots)).toBeCloseTo(speech, 5);
    expect(waveBarHeight(waveSlotValue(w, slots - 1, slots)!, 32)).toBe(21);

    // Next frame drops to quiet onset (−56 dB): peak holds within the 70 ms bar, then after tick quiet bar is visible.
    t += frameMs;
    stepWave(w, t, quiet, slots, WAVE_TICK_MS);
    expect(waveSlotValue(w, slots - 1, slots)).toBeCloseTo(speech, 5);
    t = tickAt + WAVE_TICK_MS + 1;
    stepWave(w, t, quiet, slots, WAVE_TICK_MS);
    expect(waveSlotValue(w, slots - 2, slots)).toBeCloseTo(speech, 5);
    expect(waveSlotValue(w, slots - 1, slots)).toBeCloseTo(quiet, 5);
    expect(waveBarHeight(waveSlotValue(w, slots - 1, slots)!, 32)).toBe(6);

    // Snapshot every slot before freezing, then freezeWave: every bar must stay in the exact same slot.
    const beforeFreeze = Array.from({ length: slots }, (_, i) => waveSlotValue(w, i, slots));
    freezeWave(w, slots);
    const afterFreeze = Array.from({ length: slots }, (_, i) => waveSlotValue(w, i, slots));
    expect(afterFreeze).toEqual(beforeFreeze);

    // Repeated recording resets cleanly.
    resetWave(w);
    expect(waveSlotValue(w, slots - 1, slots)).toBeUndefined();
  });

  it('shows the time and joins the words to the text', () => {
    expect(clock(0)).toBe('0:00');
    expect(clock(7.9)).toBe('0:07');
    expect(clock(102)).toBe('1:42');
    expect(joinWords('', 'привет')).toBe('привет');
    expect(joinWords('начало', 'привет')).toBe('начало привет');
    expect(joinWords('начало\n', 'привет')).toBe('начало\nпривет');
    expect(joinWords('начало', '')).toBe('начало');
  });

  it('detects live signal only when a frame has a non-zero finite sample', () => {
    expect(hasSignal(new Float32Array(0))).toBe(false);
    expect(hasSignal(new Float32Array(128))).toBe(false);
    expect(hasSignal(new Float32Array([-0, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]))).toBe(false);
    expect(hasSignal(new Float32Array([0, 0, 1e-6, 0]))).toBe(true);
    expect(hasSignal(new Float32Array([0, -0.0005, 0]))).toBe(true);
  });

  it('resamples 48 kHz mono PCM to 16 kHz WAV with exact 3:1 averaging and chunk-boundary invariance', () => {
    const input = new Float32Array([0.3, 0.6, 0.9, -0.3, -0.3, -0.3, 1, 1, 1]);
    const whole = createPcmStream({ inputRate: 48000 });
    whole.push(input);
    const wWhole = readWav(whole.toWav());
    expect(wWhole.sampleRate).toBe(TARGET_SAMPLE_RATE);
    expect(wWhole.channels).toBe(1);
    expect(wWhole.bitsPerSample).toBe(16);
    expect([...wWhole.samples]).toEqual([Math.trunc(0.6 * 0x7fff), Math.trunc(-0.3 * 0x8000), 32767]);

    // Splitting arbitrarily across chunks must yield identical PCM output.
    const chunked = createPcmStream({ inputRate: 48000 });
    chunked.push(input.subarray(0, 2));
    chunked.push(input.subarray(2, 5));
    chunked.push(input.subarray(5));
    expect([...readWav(chunked.toWav()).samples]).toEqual([...wWhole.samples]);
  });

  it('resamples 44.1 kHz to 16 kHz identically whether fed whole or in 128-sample quanta', () => {
    const totalIn = 4410; // 0.1 s at 44.1 kHz → 1600 samples at 16 kHz
    const input = new Float32Array(totalIn);
    for (let i = 0; i < totalIn; i++) input[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 44100);

    const whole = createPcmStream({ inputRate: 44100 });
    whole.push(input);
    const wWhole = readWav(whole.toWav());
    expect(wWhole.sampleRate).toBe(16000);
    expect(wWhole.samples.length).toBe(1600);

    const chunked = createPcmStream({ inputRate: 44100 });
    for (let off = 0; off < input.length; off += 128) chunked.push(input.subarray(off, off + 128));
    const wChunked = readWav(chunked.toWav());
    expect([...wChunked.samples]).toEqual([...wWhole.samples]);
  });

  it('supports 16 kHz passthrough and 8 kHz upsampling with chunk-boundary invariance', () => {
    const pass = createPcmStream({ inputRate: 16000 });
    pass.push(new Float32Array([0, 0.5, -1]));
    expect([...readWav(pass.toWav()).samples]).toEqual([0, 16383, -32768]);

    const upWhole = createPcmStream({ inputRate: 8000 });
    upWhole.push(new Float32Array([0, 1, 0]));
    const upSplit = createPcmStream({ inputRate: 8000 });
    upSplit.push(new Float32Array([0]));
    upSplit.push(new Float32Array([1]));
    upSplit.push(new Float32Array([0]));
    expect([...readWav(upSplit.toWav()).samples]).toEqual([...readWav(upWhole.toWav()).samples]);
    expect(readWav(upWhole.toWav()).samples.length).toBe(6);
  });

  it('enforces maxBytes on createPcmStream and encodeWavPcm16 with a valid WAV header', () => {
    const maxBytes = WAV_HEADER_BYTES + 20; // room for 10 samples
    const stream = createPcmStream({ inputRate: 48000, maxBytes });
    stream.push(new Float32Array(300).fill(0.5)); // would be 100 output samples
    expect(stream.full).toBe(true);
    expect(stream.samples).toBe(10);
    // Further pushes do not grow past the limit.
    stream.push(new Float32Array(300).fill(-0.5));
    expect(stream.samples).toBe(10);
    const wav = stream.toWav();
    expect(wav.byteLength).toBe(maxBytes);
    const parsed = readWav(wav);
    expect(parsed.riffSize).toBe(36 + 20);
    expect(parsed.dataBytes).toBe(20);
    expect(parsed.samples.length).toBe(10);

    const capped = encodeWavPcm16([new Int16Array(50).fill(1000)], 16000, WAV_HEADER_BYTES + 12);
    expect(capped.byteLength).toBe(WAV_HEADER_BYTES + 12);
    expect(readWav(capped).samples.length).toBe(6);
  });

  it('flushes trailing partial downsampling sample idempotently on repeated toWav() calls', () => {
    const stream = createPcmStream({ inputRate: 48000 });
    stream.push(new Float32Array([0.5, 0.5, 0.5, 1.0])); // 1 full triplet + 1 trailing sample
    const first = readWav(stream.toWav());
    const second = readWav(stream.toWav());
    expect([...first.samples]).toEqual([16383, 32767]);
    expect([...second.samples]).toEqual([...first.samples]);
  });
});
