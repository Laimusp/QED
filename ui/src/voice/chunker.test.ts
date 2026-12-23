import { describe, expect, it } from 'vitest';
import { WAV_HEADER_BYTES, createPcmStream, pcmHasPossibleSpeech, sliceWavBuffer, wavPcm16, wavSampleCount } from './audio';
import { createVoiceChunker } from './chunker';

const RATE = 16000;

/** Generates deterministic tone burst (speech-like RMS in dBFS) into `target[start..end)`. */
function writeTone(target: Float32Array, rate: number, startSec: number, endSec: number, dbFs: number, freq = 220) {
  const amp = 10 ** (dbFs / 20) * Math.SQRT2;
  const s = Math.max(0, Math.floor(startSec * rate));
  const e = Math.min(target.length, Math.floor(endSec * rate));
  for (let i = s; i < e; i++) {
    target[i] += amp * Math.sin((2 * Math.PI * freq * i) / rate);
  }
}

/** Adds deterministic low-amplitude broadband noise (dBFS) across `target`. */
function addNoise(target: Float32Array, dbFs: number, seed = 42) {
  const amp = 10 ** (dbFs / 20) * Math.sqrt(3);
  let x = seed >>> 0;
  for (let i = 0; i < target.length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    const u = (x / 0xffffffff) * 2 - 1;
    target[i] += u * amp;
  }
}

function concatWavPcm(wavs: readonly ArrayBuffer[]): Int16Array {
  const parts = wavs.map(wavPcm16);
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Int16Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

describe('streaming voice chunker and pause detector (T-359)', () => {
  it('strict mode (pauseSplit=false) cuts 14 s continuous speech at 5 s interval into exact 5 + 5 + 4 s matching full WAV bit-for-bit', () => {
    for (const inputRate of [48000, 44100]) {
      const signal = new Float32Array(Math.round(14 * inputRate));
      writeTone(signal, inputRate, 0, 14, -22, 240);

      const pcm = createPcmStream({ inputRate, targetRate: RATE });
      const chunker = createVoiceChunker({ seconds: 5, pauseSplit: false, sampleRate: RATE });
      const reader = { samples: () => pcm.samples, readPcm: (s: number, e: number) => pcm.readPcm(s, e) };

      let cursor = 0;
      const chunks: ArrayBuffer[] = [];
      for (let off = 0; off < signal.length; off += 512) {
        pcm.push(signal.subarray(off, Math.min(signal.length, off + 512)));
        for (const cut of chunker.nextCuts(reader, cursor, 2)) {
          chunks.push(pcm.sliceWav(cursor, cut));
          cursor = cut;
        }
      }
      const fullWav = pcm.toWav();
      const totalSamples = wavSampleCount(fullWav);
      if (totalSamples > cursor) chunks.push(sliceWavBuffer(fullWav, cursor, totalSamples, RATE));

      expect(chunks.map((c) => wavSampleCount(c))).toEqual([80_000, 80_000, 64_000]);
      expect(chunks.map((c) => Math.round((wavSampleCount(c) / RATE) * 1000))).toEqual([5000, 5000, 4000]);
      expect([...concatWavPcm(chunks)]).toEqual([...wavPcm16(fullWav)]);
      expect(chunks.every((c) => c.byteLength > WAV_HEADER_BYTES)).toBe(true);
    }
  });

  it('pause mode waits in continuous 14 s speech (with only 130 ms dips) until stop — zero early cuts', () => {
    const signal = new Float32Array(14 * RATE);
    writeTone(signal, RATE, 0, 5.5, -22, 210);
    // 130 ms dip (shorter than 300 ms minimum)
    writeTone(signal, RATE, 5.63, 10.2, -22, 210);
    writeTone(signal, RATE, 10.33, 14, -22, 210);

    const pcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    const chunker = createVoiceChunker({ seconds: 5, pauseSplit: true, sampleRate: RATE });
    const reader = { samples: () => pcm.samples, readPcm: (s: number, e: number) => pcm.readPcm(s, e) };

    const cuts: number[] = [];
    for (let off = 0; off < signal.length; off += 512) {
      pcm.push(signal.subarray(off, Math.min(signal.length, off + 512)));
      cuts.push(...chunker.nextCuts(reader, 0, 2));
    }
    expect(cuts).toEqual([]);
  });

  it('pause mode cuts inside 360 ms pause after 5 s and inside second pause after next 5 s without losing or overlapping audio', () => {
    const signal = new Float32Array(14 * RATE);
    writeTone(signal, RATE, 0, 5.84, -22, 220);
    // Pause 1: 5.84–6.20 s (360 ms)
    writeTone(signal, RATE, 6.2, 11.05, -22, 260);
    // Pause 2: 11.05–11.40 s (350 ms)
    writeTone(signal, RATE, 11.4, 14, -22, 200);

    const pcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    const chunker = createVoiceChunker({ seconds: 5, pauseSplit: true, sampleRate: RATE });
    const reader = { samples: () => pcm.samples, readPcm: (s: number, e: number) => pcm.readPcm(s, e) };

    let cursor = 0;
    const cutSeconds: number[] = [];
    const chunks: ArrayBuffer[] = [];
    for (let off = 0; off < signal.length; off += 512) {
      pcm.push(signal.subarray(off, Math.min(signal.length, off + 512)));
      for (const cut of chunker.nextCuts(reader, cursor, 2)) {
        chunks.push(pcm.sliceWav(cursor, cut));
        cutSeconds.push(cut / RATE);
        cursor = cut;
      }
    }
    const fullWav = pcm.toWav();
    chunks.push(sliceWavBuffer(fullWav, cursor, wavSampleCount(fullWav), RATE));

    expect(cutSeconds).toHaveLength(2);
    expect(cutSeconds[0]).toBeGreaterThanOrEqual(5.84);
    expect(cutSeconds[0]).toBeLessThanOrEqual(6.2);
    expect(cutSeconds[1]).toBeGreaterThanOrEqual(11.05);
    expect(cutSeconds[1]).toBeLessThanOrEqual(11.4);
    expect([...concatWavPcm(chunks)]).toEqual([...wavPcm16(fullWav)]);
  });

  it('pause mode adapts to moderate room hum (−46 dB) and quiet speech (−35 dB), and holds off during loud constant noise (−30 dB)', () => {
    // Moderate room hum (−46 dB) + speech (−20 dB) + 350 ms pause → cuts inside pause
    const room = new Float32Array(8 * RATE);
    addNoise(room, -46, 1);
    writeTone(room, RATE, 0, 5.5, -20, 230);
    writeTone(room, RATE, 5.85, 8, -20, 230);
    const roomPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    roomPcm.push(room);
    const roomChunker = createVoiceChunker({ seconds: 5, pauseSplit: true, sampleRate: RATE });
    const roomCuts = roomChunker.nextCuts({ samples: () => roomPcm.samples, readPcm: roomPcm.readPcm }, 0, 2, true);
    expect(roomCuts).toHaveLength(1);
    expect(roomCuts[0] / RATE).toBeGreaterThanOrEqual(5.5);
    expect(roomCuts[0] / RATE).toBeLessThanOrEqual(5.85);

    // Quiet speech (−35 dB) + silence + 350 ms pause → cuts inside pause
    const quiet = new Float32Array(8 * RATE);
    writeTone(quiet, RATE, 0, 5.4, -35, 220);
    writeTone(quiet, RATE, 5.75, 8, -35, 220);
    const quietPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    quietPcm.push(quiet);
    const quietChunker = createVoiceChunker({ seconds: 5, pauseSplit: true, sampleRate: RATE });
    const quietCuts = quietChunker.nextCuts({ samples: () => quietPcm.samples, readPcm: quietPcm.readPcm }, 0, 2, true);
    expect(quietCuts).toHaveLength(1);
    expect(quietCuts[0] / RATE).toBeGreaterThanOrEqual(5.4);
    expect(quietCuts[0] / RATE).toBeLessThanOrEqual(5.75);

    // Loud constant noise (−30 dB) overlapping speech (−18 dB) → holds chunk without guessing
    const noisy = new Float32Array(8 * RATE);
    addNoise(noisy, -30, 7);
    writeTone(noisy, RATE, 0, 5.5, -18, 220);
    writeTone(noisy, RATE, 5.9, 8, -18, 220);
    const noisyPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    noisyPcm.push(noisy);
    const noisyChunker = createVoiceChunker({ seconds: 5, pauseSplit: true, sampleRate: RATE });
    expect(noisyChunker.nextCuts({ samples: () => noisyPcm.samples, readPcm: noisyPcm.readPcm }, 0, 2, true)).toEqual([]);
  });

  it('picks the latest valid pause when deferred after busy slots, and never cuts pure silence', () => {
    const signal = new Float32Array(13 * RATE);
    writeTone(signal, RATE, 0, 5.5, -22, 220);
    // Pause 1: 5.5–5.9 s
    writeTone(signal, RATE, 5.9, 10.2, -22, 240);
    // Pause 2: 10.2–10.6 s
    writeTone(signal, RATE, 10.6, 13, -22, 210);
    const pcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    pcm.push(signal);
    const chunker = createVoiceChunker({ seconds: 5, pauseSplit: true, sampleRate: RATE });
    const latest = chunker.nextCuts({ samples: () => pcm.samples, readPcm: pcm.readPcm }, 0, 1, true);
    expect(latest).toHaveLength(1);
    expect(latest[0] / RATE).toBeGreaterThanOrEqual(10.2);
    expect(latest[0] / RATE).toBeLessThanOrEqual(10.6);

    // Pause starting slightly before 5.0 s (4.95–5.60 s) still yields a valid pause cut ≥ 5.0 s
    const earlyPause = new Float32Array(8 * RATE);
    writeTone(earlyPause, RATE, 0, 4.95, -22, 220);
    writeTone(earlyPause, RATE, 5.6, 8, -22, 220);
    const earlyPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    earlyPcm.push(earlyPause);
    const earlyChunker = createVoiceChunker({ seconds: 5, pauseSplit: true, sampleRate: RATE });
    const earlyCuts = earlyChunker.nextCuts({ samples: () => earlyPcm.samples, readPcm: earlyPcm.readPcm }, 0, 2);
    expect(earlyCuts).toHaveLength(1);
    expect(earlyCuts[0] / RATE).toBeGreaterThanOrEqual(5.0);
    expect(earlyCuts[0] / RATE).toBeLessThanOrEqual(5.6);

    // Pure leading silence → no cut
    const silence = new Float32Array(8 * RATE);
    const silPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    silPcm.push(silence);
    const silChunker = createVoiceChunker({ seconds: 5, pauseSplit: true, sampleRate: RATE });
    expect(silChunker.nextCuts({ samples: () => silPcm.samples, readPcm: silPcm.readPcm }, 0, 2)).toEqual([]);
  });

  it('classifies near-digital silence conservatively in pcmHasPossibleSpeech', () => {
    expect(pcmHasPossibleSpeech(new Int16Array(0))).toBe(false);
    expect(pcmHasPossibleSpeech(new Int16Array(1600))).toBe(false);

    const quietRoom = new Float32Array(1600);
    addNoise(quietRoom, -65, 3);
    const roomPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    roomPcm.push(quietRoom);
    expect(pcmHasPossibleSpeech(roomPcm.readPcm(0, roomPcm.samples))).toBe(false);

    const whisper = new Float32Array(1600);
    writeTone(whisper, RATE, 0.01, 0.06, -45, 300);
    const wPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    wPcm.push(whisper);
    expect(pcmHasPossibleSpeech(wPcm.readPcm(0, wPcm.samples))).toBe(true);
  });
});
