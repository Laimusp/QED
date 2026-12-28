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

  it('adaptive speech check rejects room-hum tail and short click after pause while keeping real short words (T-388)', () => {
    // 0–10.0 s speech (-20 dBFS), 10.0–10.6 s room hum (-42 dBFS) with a 25 ms tap/click (-10 dBFS) at 10.45 s
    const signal = new Float32Array(Math.round(10.6 * RATE));
    addNoise(signal, -42, 11);
    writeTone(signal, RATE, 0, 10.0, -20, 220);
    writeTone(signal, RATE, 10.45, 10.475, -10, 900); // 25 ms screen tap click

    const pcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    pcm.push(signal);
    const reader = { samples: () => pcm.samples, readPcm: pcm.readPcm };
    const chunker = createVoiceChunker({ seconds: 10, pauseSplit: true, sampleRate: RATE });
    const cuts = chunker.nextCuts(reader, 0, 2);
    expect(cuts).toHaveLength(1);
    const cut = cuts[0];

    // Main speech chunk has speech; trailing room noise + 25 ms click does NOT
    const mainCheck = chunker.analyzeSpeech(0, cut);
    expect(mainCheck.hasSpeech).toBe(true);

    const tailCheck = chunker.analyzeSpeech(cut, pcm.samples);
    expect(tailCheck.hasSpeech).toBe(false);
    expect(tailCheck.reason).toBe('click');
    expect(tailCheck.maxRunMs).toBeLessThan(60);

    // Pure room-hum tail (-42 dBFS, no click) → noise
    const humOnly = new Float32Array(Math.round(10.6 * RATE));
    addNoise(humOnly, -42, 12);
    writeTone(humOnly, RATE, 0, 10.0, -20, 220);
    const humPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    humPcm.push(humOnly);
    const humChunker = createVoiceChunker({ seconds: 10, pauseSplit: true, sampleRate: RATE });
    const humCuts = humChunker.nextCuts({ samples: () => humPcm.samples, readPcm: humPcm.readPcm }, 0, 2);
    expect(humCuts).toHaveLength(1);
    const humTail = humChunker.analyzeSpeech(humCuts[0], humPcm.samples);
    expect(humTail.hasSpeech).toBe(false);
    expect(humTail.reason).toBe('noise');

    // Two separate 20 ms clicks in tail still do NOT count as sustained speech
    const doubleClick = new Float32Array(Math.round(10.7 * RATE));
    addNoise(doubleClick, -42, 13);
    writeTone(doubleClick, RATE, 0, 10.0, -20, 220);
    writeTone(doubleClick, RATE, 10.35, 10.37, -12, 800);
    writeTone(doubleClick, RATE, 10.55, 10.57, -14, 700);
    const dcPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    dcPcm.push(doubleClick);
    const dcChunker = createVoiceChunker({ seconds: 10, pauseSplit: true, sampleRate: RATE });
    const dcCuts = dcChunker.nextCuts({ samples: () => dcPcm.samples, readPcm: dcPcm.readPcm }, 0, 2);
    expect(dcCuts).toHaveLength(1);
    const dcTail = dcChunker.analyzeSpeech(dcCuts[0], dcPcm.samples);
    expect(dcTail.hasSpeech).toBe(false);
    expect(dcTail.reason).toBe('click');

    // Real short trailing word (120 ms at -24 dBFS) after pause IS detected as speech
    const withWord = new Float32Array(Math.round(10.8 * RATE));
    addNoise(withWord, -42, 14);
    writeTone(withWord, RATE, 0, 10.0, -20, 220);
    writeTone(withWord, RATE, 10.5, 10.62, -24, 260); // 120 ms word «да»
    const wordPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    wordPcm.push(withWord);
    const wordChunker = createVoiceChunker({ seconds: 10, pauseSplit: true, sampleRate: RATE });
    const wordCuts = wordChunker.nextCuts({ samples: () => wordPcm.samples, readPcm: wordPcm.readPcm }, 0, 2);
    expect(wordCuts).toHaveLength(1);
    const wordTail = wordChunker.analyzeSpeech(wordCuts[0], wordPcm.samples);
    expect(wordTail.hasSpeech).toBe(true);
  });

  it('adaptive speech check works in strict mode (pauseSplit=false) for room noise, loud background and continuous speech (T-388)', () => {
    // Strict 5 s: 0–5 s speech (-20 dBFS), 5–6.2 s room hum (-42 dBFS) + 20 ms click
    const strict = new Float32Array(Math.round(6.2 * RATE));
    addNoise(strict, -42, 21);
    writeTone(strict, RATE, 0, 4.9, -20, 220);
    writeTone(strict, RATE, 5.8, 5.82, -12, 850);
    const pcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    pcm.push(strict);
    const reader = { samples: () => pcm.samples, readPcm: pcm.readPcm };
    const chunker = createVoiceChunker({ seconds: 5, pauseSplit: false, sampleRate: RATE });
    const cuts = chunker.nextCuts(reader, 0, 2);
    expect(cuts).toEqual([5 * RATE]);
    expect(chunker.analyzeSpeech(0, cuts[0]).hasSpeech).toBe(true);
    const tail = chunker.analyzeSpeech(cuts[0], pcm.samples);
    expect(tail.hasSpeech).toBe(false);
    expect(tail.reason).toBe('click');

    // Strict 5 s with loud constant background (-30 dBFS) + speech (-18 dBFS): noise tail rejected, speech tail kept
    const loudBg = new Float32Array(Math.round(6.0 * RATE));
    addNoise(loudBg, -30, 22);
    writeTone(loudBg, RATE, 0, 4.9, -18, 220);
    const loudPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    loudPcm.push(loudBg);
    const loudChunker = createVoiceChunker({ seconds: 5, pauseSplit: false, sampleRate: RATE });
    loudChunker.analyze({ samples: () => loudPcm.samples, readPcm: loudPcm.readPcm });
    expect(loudChunker.analyzeSpeech(0, 5 * RATE).hasSpeech).toBe(true);
    expect(loudChunker.analyzeSpeech(5 * RATE, loudPcm.samples).hasSpeech).toBe(false);

    // Continuous speech without any pause in strict mode: every chunk and tail stays classified as speech
    const cont = new Float32Array(Math.round(6.0 * RATE));
    writeTone(cont, RATE, 0, 6.0, -22, 220);
    const contPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    contPcm.push(cont);
    const contChunker = createVoiceChunker({ seconds: 5, pauseSplit: false, sampleRate: RATE });
    contChunker.analyze({ samples: () => contPcm.samples, readPcm: contPcm.readPcm });
    expect(contChunker.analyzeSpeech(0, 5 * RATE).hasSpeech).toBe(true);
    expect(contChunker.analyzeSpeech(5 * RATE, contPcm.samples).hasSpeech).toBe(true);

    // Quiet whispered speech (-38 dBFS) in quiet room (-65 dBFS): whisper kept, room hum rejected
    const quiet = new Float32Array(Math.round(6.0 * RATE));
    addNoise(quiet, -65, 23);
    writeTone(quiet, RATE, 0, 4.8, -38, 240);
    writeTone(quiet, RATE, 5.2, 5.4, -38, 240);
    const quietPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    quietPcm.push(quiet);
    const quietChunker = createVoiceChunker({ seconds: 5, pauseSplit: false, sampleRate: RATE });
    quietChunker.analyze({ samples: () => quietPcm.samples, readPcm: quietPcm.readPcm });
    expect(quietChunker.analyzeSpeech(5 * RATE, quietPcm.samples).hasSpeech).toBe(true);
    expect(quietChunker.analyzeSpeech(Math.round(5.5 * RATE), quietPcm.samples).hasSpeech).toBe(false);
  });

  it('findPauseCut ignores isolated clicks in room noise after an earlier pause cut (T-388)', () => {
    const signal = new Float32Array(Math.round(12.0 * RATE));
    addNoise(signal, -44, 31);
    writeTone(signal, RATE, 0, 5.2, -20, 220);
    // Pause 1: 5.2–5.7 s → cuts around 5.45 s; afterwards only room noise + one 20 ms desk tap at 8.0 s
    writeTone(signal, RATE, 8.0, 8.02, -12, 900);
    const pcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    pcm.push(signal);
    const reader = { samples: () => pcm.samples, readPcm: pcm.readPcm };
    const chunker = createVoiceChunker({ seconds: 5, pauseSplit: true, sampleRate: RATE });
    const cut1 = chunker.nextCuts(reader, 0, 2);
    expect(cut1).toHaveLength(1);
    // Second interval (5.45–12.0 s) has only noise + 20 ms click → must NOT cut
    expect(chunker.nextCuts(reader, cut1[0], 2)).toEqual([]);
  });

  it('findPauseCut uses speechThresholdDb and never cuts silent room-noise pauses at −44 dB floor with −26 dB speech (T-411)', () => {
    // Live T-389 failure case: speech at −26 dBFS, room noise at −44 dBFS → old formula gave speechMin = −44 <= threshold (−40)
    const signal = new Float32Array(Math.round(25.0 * RATE));
    addNoise(signal, -44, 41);
    writeTone(signal, RATE, 0, 10.0, -26, 220);
    // 10.0–23.0 s is pure −44 dB room noise (> 12 s thinking pause), then real speech 23.0–24.0 s + 400 ms pause
    writeTone(signal, RATE, 23.0, 24.0, -26, 240);

    const pcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    const reader = { samples: () => pcm.samples, readPcm: pcm.readPcm };
    const chunker = createVoiceChunker({ seconds: 10, pauseSplit: true, sampleRate: RATE });

    // First cut after 10 s speech inside the pause around 10.15 s
    pcm.push(signal.subarray(0, Math.round(10.5 * RATE)));
    const cut1 = chunker.nextCuts(reader, 0, 2);
    expect(cut1).toHaveLength(1);
    expect(cut1[0] / RATE).toBeGreaterThanOrEqual(10.0);
    expect(cut1[0] / RATE).toBeLessThanOrEqual(10.5);

    // Feed 12.5 s of pure −44 dB room noise (10.5–23.0 s): must NOT emit any cut (neither live nor pickLatest)
    for (let sec = 11.0; sec <= 23.0; sec += 0.5) {
      const end = Math.round(sec * RATE);
      pcm.push(signal.subarray(pcm.samples, end));
      expect(chunker.nextCuts(reader, cut1[0], 2, false)).toEqual([]);
      expect(chunker.nextCuts(reader, cut1[0], 2, true)).toEqual([]);
    }

    // Once real speech resumes (23.0–24.0 s) and pauses (24.0–24.5 s), cuts cleanly inside the pause
    pcm.push(signal.subarray(pcm.samples, Math.round(24.5 * RATE)));
    const cut2 = chunker.nextCuts(reader, cut1[0], 2);
    expect(cut2).toHaveLength(1);
    expect(cut2[0] / RATE).toBeGreaterThanOrEqual(24.0);
    expect(cut2[0] / RATE).toBeLessThanOrEqual(24.5);
    expect(chunker.analyzeSpeech(cut1[0], cut2[0]).hasSpeech).toBe(true);
  });

  it('findPauseCut rejects 80–100 ms breaths/rustles and scattered clicks in pauses while keeping 60 ms final tail threshold (T-411)', () => {
    // 90 ms breath alone during an 11.5 s pause (10.15–21.8 s) must NOT trigger an intermediate cut
    const breathOnly = new Float32Array(Math.round(22.0 * RATE));
    addNoise(breathOnly, -44, 52);
    writeTone(breathOnly, RATE, 0, 10.0, -26, 220);
    writeTone(breathOnly, RATE, 15.0, 15.09, -28, 350); // 90 ms breath
    const bPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    bPcm.push(breathOnly);
    const bReader = { samples: () => bPcm.samples, readPcm: bPcm.readPcm };
    const bChunker = createVoiceChunker({ seconds: 10, pauseSplit: true, sampleRate: RATE });
    const bCut1 = bChunker.nextCuts(bReader, 0, 2);
    expect(bCut1).toHaveLength(1);
    expect(bChunker.nextCuts(bReader, bCut1[0], 2, false)).toEqual([]);
    expect(bChunker.nextCuts(bReader, bCut1[0], 2, true)).toEqual([]);

    // Same 90 ms voice burst as a FINAL tail IS still preserved by analyzeSpeech (60 ms threshold untouched)
    expect(bChunker.analyzeSpeech(bCut1[0], bPcm.samples).hasSpeech).toBe(true);

    // 25 scattered 10 ms clicks (250 ms active, maxRun 10 ms < 60 ms) must NOT trigger an intermediate cut
    const clicksOnly = new Float32Array(Math.round(22.0 * RATE));
    addNoise(clicksOnly, -44, 53);
    writeTone(clicksOnly, RATE, 0, 10.0, -26, 220);
    for (let k = 0; k < 25; k++) {
      const t = 11.0 + k * 0.3;
      writeTone(clicksOnly, RATE, t, t + 0.01, -18, 900);
    }
    const cPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    cPcm.push(clicksOnly);
    const cReader = { samples: () => cPcm.samples, readPcm: cPcm.readPcm };
    const cChunker = createVoiceChunker({ seconds: 10, pauseSplit: true, sampleRate: RATE });
    const cCut1 = cChunker.nextCuts(cReader, 0, 2);
    expect(cCut1).toHaveLength(1);
    expect(cChunker.nextCuts(cReader, cCut1[0], 2, false)).toEqual([]);
    expect(cChunker.nextCuts(cReader, cCut1[0], 2, true)).toEqual([]);

    // A real 150 ms word (≥ 120 ms contiguous) DOES allow an intermediate pause cut
    const shortWord = new Float32Array(Math.round(22.0 * RATE));
    addNoise(shortWord, -44, 54);
    writeTone(shortWord, RATE, 0, 10.0, -26, 220);
    writeTone(shortWord, RATE, 15.0, 15.15, -26, 240);
    const wPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    wPcm.push(shortWord);
    const wReader = { samples: () => wPcm.samples, readPcm: wPcm.readPcm };
    const wChunker = createVoiceChunker({ seconds: 10, pauseSplit: true, sampleRate: RATE });
    const wCut1 = wChunker.nextCuts(wReader, 0, 2);
    expect(wCut1).toHaveLength(1);
    const wCut2 = wChunker.nextCuts(wReader, wCut1[0], 2);
    expect(wCut2).toHaveLength(1);
    expect(wCut2[0] / RATE).toBeGreaterThanOrEqual(20.0);

    // Speech starting right AFTER a long pause must never retroactively qualify the preceding pause (pickLatest=true)
    const afterPause = new Float32Array(Math.round(24.0 * RATE));
    addNoise(afterPause, -44, 55);
    writeTone(afterPause, RATE, 0, 10.0, -26, 220);
    // Two 90 ms bursts (180 ms active < 200 ms, maxRun 90 ms < 120 ms) before a long pause 12.0–22.0 s
    writeTone(afterPause, RATE, 11.0, 11.09, -26, 230);
    writeTone(afterPause, RATE, 11.5, 11.59, -26, 230);
    // Real speech starts at 22.0–24.0 s with NO pause after it
    writeTone(afterPause, RATE, 22.0, 24.0, -26, 230);
    const apPcm = createPcmStream({ inputRate: RATE, targetRate: RATE });
    apPcm.push(afterPause);
    const apReader = { samples: () => apPcm.samples, readPcm: apPcm.readPcm };
    const apChunker = createVoiceChunker({ seconds: 10, pauseSplit: true, sampleRate: RATE });
    const apCut1 = apChunker.nextCuts(apReader, 0, 2);
    expect(apCut1).toHaveLength(1);
    expect(apChunker.nextCuts(apReader, apCut1[0], 2, true)).toEqual([]);
  });
});
