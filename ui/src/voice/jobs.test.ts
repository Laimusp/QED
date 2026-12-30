import { describe, expect, it } from 'vitest';
import type { VoiceChunkLogEvent } from '@shared/api';
import { createPcmStream, wavSampleCount } from './audio';
import { EMPTY_CHUNK_WORDS, EMPTY_FALLBACK_WORDS, NOT_HEARD, REASK_MAX, createVoiceJobs, type VoiceThen } from './jobs';

/** A request the test answers by hand. */
interface Call {
  id: string;
  audio: Blob;
  signal: AbortSignal;
  chunk?: { target: string; chunk?: boolean; fallback?: boolean; local?: boolean };
  answer(text: string): void;
  refuse(status: number, message: string, body?: unknown): void;
}

function bench() {
  const calls: Call[] = [];
  const cancelledLocal: string[] = [];
  const events: VoiceChunkLogEvent[] = [];
  const archived: Array<{ baseId: string; target: string; chunks: number[]; audio: Blob }> = [];
  const page = { hidden: false, onVisibility: null as (() => void) | null };
  const waits: number[] = [];
  let n = 0;
  let now = 10_000;
  const jobs = createVoiceJobs({
    cancelLocal: (id) => void cancelledLocal.push(id),
    transcribe: (audio, signal, id, chunk) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        calls.push({
          id,
          audio,
          signal,
          chunk,
          answer: (text) => resolve({ text }),
          refuse: (status, message, body) => reject(Object.assign(new Error(message), { status, body })),
        });
      }),
    toWav: async (b) => new Blob([await b.arrayBuffer()], { type: 'audio/wav' }),
    hidden: () => page.hidden,
    onVisibility: (fn) => {
      page.onVisibility = fn;
    },
    wait: async (ms) => {
      waits.push(ms);
    },
    newId: () => `rec-${String(++n).padStart(8, '0')}`,
    now: () => now,
    onChunkEvent: (ev) => void events.push(ev),
    onArchiveChunked: (payload) => void archived.push(payload),
  });
  const got: Array<[string, VoiceThen]> = [];
  const field = (w: string, then: VoiceThen) => void got.push([w, then]);
  const kept: Array<[string, VoiceThen]> = [];
  const keep = (w: string, then: VoiceThen) => void kept.push([w, then]);
  const setHidden = (hidden: boolean) => {
    page.hidden = hidden;
    page.onVisibility?.();
  };
  const advance = (ms: number) => {
    now += ms;
  };
  return { jobs, calls, cancelledLocal, events, archived, waits, got, field, kept, keep, setHidden, advance };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const wav = () => new Blob(['RIFF'], { type: 'audio/wav' });
const broken = (c: Call) => c.refuse(0, 'сервер недоступен (Failed to fetch)');

describe('the recognitions of the voice input by field (T-166)', () => {
  it('pins local destination on 409, manual and visibility retries including background delivery', async () => {
    const b = bench();
    const route = { local: true, target: 'pinned' };
    b.jobs.begin('chat:demo', wav(), 'send', b.keep, route);
    await tick();
    b.calls[0].refuse(409, 'Настройки изменились');
    await tick();
    expect(b.jobs.slot('chat:demo').problem?.retry).toBe(true);
    b.jobs.retry('chat:demo');
    await tick();
    b.setHidden(true);
    broken(b.calls[1]);
    await tick();
    b.setHidden(false);
    await tick();
    expect(b.calls.map(c => c.chunk)).toEqual([route, route, route]);
    expect(new Set(b.calls.map(c => c.id)).size).toBe(1);
    b.calls[2].answer('ответ');
    await tick();
    expect(b.kept).toEqual([['ответ', 'send']]);
  });

  it('the field on screen gets the words and where they go; the slot is busy while OpenRouter listens', async () => {
    const b = bench();
    b.jobs.attach('chat:s1', b.field);
    b.jobs.begin('chat:s1', Promise.resolve(wav()), 'send', b.keep);
    expect(b.jobs.slot('chat:s1')).toEqual({ busy: 'send', problem: null });
    await tick();
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0].id).toBe('rec-00000001');
    b.calls[0].answer('  привет  ');
    await tick();
    expect(b.got).toEqual([['привет', 'send']]);
    expect(b.kept).toEqual([]);
    expect(b.jobs.slot('chat:s1')).toEqual({ busy: null, problem: null });
  });

  it('the field went away (another session’s tab): the recognition goes on and passes `then` to keep (T-343)', async () => {
    const b = bench();
    const off = b.jobs.attach('chat:s1', b.field);
    b.jobs.begin('chat:s1', Promise.resolve(wav()), 'send', b.keep);
    off();
    await tick();
    expect(b.calls[0].signal.aborted).toBe(false);
    b.calls[0].answer('слова');
    await tick();
    expect(b.kept).toEqual([['слова', 'send']]);
    expect(b.got).toEqual([]);
  });

  it('retry after a failed ↑ recognition preserves then="send" for keep when the field goes away (T-343)', async () => {
    const b = bench();
    const off = b.jobs.attach('chat:s1', b.field);
    b.jobs.begin('chat:s1', Promise.resolve(wav()), 'send', b.keep);
    await tick();
    broken(b.calls[0]);
    await tick();
    expect(b.jobs.slot('chat:s1').problem?.retry).toBe(true);
    b.jobs.retry('chat:s1', b.keep);
    expect(b.jobs.slot('chat:s1')).toEqual({ busy: 'send', problem: null });
    off();
    await tick();
    expect(b.calls[1].id).toBe('rec-00000001');
    b.calls[1].answer('после повтора');
    await tick();
    expect(b.kept).toEqual([['после повтора', 'send']]);
    expect(b.got).toEqual([]);
  });

  it('the field came back while OpenRouter listens: it shows the recognition going and gets the words as asked', async () => {
    const b = bench();
    const off = b.jobs.attach('chat:s1', b.field);
    b.jobs.begin('chat:s1', Promise.resolve(wav()), 'send', b.keep);
    off();
    // the other session's field is its own
    expect(b.jobs.slot('chat:s2')).toEqual({ busy: null, problem: null });
    const seen: string[] = [];
    const unsub = b.jobs.subscribe('chat:s1', () => seen.push(String(b.jobs.slot('chat:s1').busy)));
    expect(b.jobs.slot('chat:s1').busy).toBe('send');
    b.jobs.attach('chat:s1', b.field);
    await tick();
    b.calls[0].answer('слова');
    await tick();
    expect(b.got).toEqual([['слова', 'send']]);
    expect(b.kept).toEqual([]);
    expect(seen).toEqual(['null']);
    unsub();
  });

  it('a recording still being finished (the field went while it recorded) is recognized once it is ready', async () => {
    const b = bench();
    let done!: (blob: Blob) => void;
    b.jobs.begin('chat:s1', new Promise<Blob>((r) => (done = r)), 'field', b.keep);
    expect(b.jobs.slot('chat:s1').busy).toBe('field');
    await tick();
    expect(b.calls).toHaveLength(0);
    done(new Blob(['opus'], { type: 'audio/webm' }));
    await tick();
    await tick();
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0].audio.type).toBe('audio/wav');
    b.calls[0].answer('конец');
    await tick();
    expect(b.kept).toEqual([['конец', 'field']]);
  });

  it('the page back in sight while the request went: asked anew with the same id, the words come once', async () => {
    const b = bench();
    b.jobs.attach('chat:s1', b.field);
    b.jobs.begin('chat:s1', Promise.resolve(wav()), 'field', b.keep);
    await tick();
    b.setHidden(true);
    expect(b.calls[0].signal.aborted).toBe(false);
    b.setHidden(false);
    expect(b.calls[0].signal.aborted).toBe(true);
    await tick();
    expect(b.calls.map((c) => c.id)).toEqual(['rec-00000001', 'rec-00000001']);
    b.calls[1].answer('слова');
    await tick();
    expect(b.got).toEqual([['слова', 'field']]);
    // a page hidden and back without a request going asks nothing
    b.setHidden(true);
    b.setHidden(false);
    await tick();
    expect(b.calls).toHaveLength(2);
  });

  it('a connection broken while the page was hidden: tried again once it is back, not «сервер недоступен»', async () => {
    const b = bench();
    b.jobs.attach('chat:s1', b.field);
    b.jobs.begin('chat:s1', Promise.resolve(wav()), 'field', b.keep);
    await tick();
    b.setHidden(true);
    broken(b.calls[0]);
    await tick();
    expect(b.calls).toHaveLength(1);
    expect(b.jobs.slot('chat:s1')).toEqual({ busy: 'field', problem: null });
    b.setHidden(false);
    await tick();
    await tick();
    expect(b.calls).toHaveLength(2);
    expect(b.calls[1].id).toBe('rec-00000001');
    expect(b.waits).toEqual([1000]);
    b.calls[1].answer('дошло');
    await tick();
    expect(b.got).toEqual([['дошло', 'field']]);
  });

  it('the connection stays broken: after REASK_MAX tries the reason shows with «Повторить», which asks under the same id', async () => {
    const b = bench();
    b.jobs.attach('chat:s1', b.field);
    b.jobs.begin('chat:s1', Promise.resolve(wav()), 'field', b.keep);
    await tick();
    b.setHidden(true);
    b.setHidden(false);
    await tick();
    for (let i = 1; i <= REASK_MAX + 1; i++) {
      broken(b.calls[i]);
      await tick();
      await tick();
    }
    expect(b.calls).toHaveLength(REASK_MAX + 2);
    expect(b.jobs.slot('chat:s1')).toEqual({ busy: null, problem: { text: 'Сервер недоступен (Failed to fetch)', retry: true, settings: false } });
    b.jobs.retry('chat:s1', b.keep);
    expect(b.jobs.slot('chat:s1')).toEqual({ busy: 'field', problem: null });
    await tick();
    expect(b.calls.at(-1)!.id).toBe('rec-00000001');
    b.calls.at(-1)!.answer('со второго раза');
    await tick();
    expect(b.got).toEqual([['со второго раза', 'field']]);
  });

  it('a page that stayed in sight: a broken connection says so at once; refusals as before', async () => {
    const b = bench();
    b.jobs.attach('k', b.field);
    b.jobs.begin('k', wav(), 'field');
    await tick();
    broken(b.calls[0]);
    await tick();
    expect(b.calls).toHaveLength(1);
    expect(b.jobs.slot('k').problem).toEqual({ text: 'Сервер недоступен (Failed to fetch)', retry: true, settings: false });
    b.jobs.begin('k', wav(), 'field');
    await tick();
    b.calls[1].refuse(409, 'голосовой ввод не настроен → вставь ключ');
    await tick();
    expect(b.jobs.slot('k').problem).toEqual({ text: 'Голосовой ввод не настроен → вставь ключ', retry: false, settings: true });
    b.jobs.begin('k', wav(), 'field');
    await tick();
    b.calls[2].refuse(415, 'запись не того вида');
    await tick();
    expect(b.jobs.slot('k').problem).toMatchObject({ retry: false, settings: false });
    b.jobs.begin('k', wav(), 'field');
    await tick();
    b.calls[3].answer('   ');
    await tick();
    expect(b.jobs.slot('k').problem).toEqual({ text: NOT_HEARD, retry: false, settings: false });
    expect(b.got).toEqual([]);
  });

  it('× drops the recognition (its answer is not taken); forget takes everything with the field', async () => {
    const b = bench();
    b.jobs.attach('k', b.field);
    b.jobs.begin('k', wav(), 'field', b.keep);
    await tick();
    b.jobs.cancel('k');
    expect(b.calls[0].signal.aborted).toBe(true);
    expect(b.jobs.slot('k').busy).toBe(null);
    await tick();
    expect(b.got).toEqual([]);
    b.jobs.retry('k', b.keep);
    expect(b.jobs.slot('k').busy).toBe(null);
    b.jobs.begin('k', wav(), 'field', b.keep);
    await tick();
    b.jobs.forget('k');
    expect(b.calls[1].signal.aborted).toBe(true);
    b.calls[1].answer('поздно');
    await tick();
    expect(b.got).toEqual([]);
    expect(b.kept).toEqual([]);
    expect(b.jobs.slot('k')).toEqual({ busy: null, problem: null });
  });

  it('a recording that did not finish (the recorder broke) says why, nothing to send again', async () => {
    const b = bench();
    b.jobs.begin('k', Promise.reject(new Error('Запись прервалась')), 'field');
    await tick();
    expect(b.calls).toHaveLength(0);
    expect(b.jobs.slot('k')).toEqual({ busy: null, problem: { text: 'Запись прервалась', retry: false, settings: false } });
    b.jobs.retry('k');
    expect(b.jobs.slot('k').busy).toBe(null);
    b.jobs.clear('k');
    expect(b.jobs.slot('k')).toEqual({ busy: null, problem: null });
  });
});

function customStream(durationSec: number, build: (buf: Float32Array, rate: number) => void) {
  const rate = 16000;
  const stream = createPcmStream({ inputRate: rate, targetRate: rate });
  const buf = new Float32Array(Math.round(durationSec * rate));
  build(buf, rate);
  return {
    stream,
    buf,
    source: {
      sampleRate: rate,
      samples: () => stream.samples,
      readPcm: (s: number, e: number) => stream.readPcm(s, e),
      sliceWav: (s: number, e: number) => stream.sliceWav(s, e),
    },
    pushUpTo(sec: number) {
      const end = Math.min(buf.length, Math.round(sec * rate));
      if (end > stream.samples) stream.push(buf.subarray(stream.samples, end));
    },
    fullBlob() {
      stream.push(buf.subarray(stream.samples));
      return new Blob([stream.toWav()], { type: 'audio/wav' });
    },
  };
}

function addTone(buf: Float32Array, rate: number, startSec: number, endSec: number, dbFs: number, freq = 220) {
  const amp = 10 ** (dbFs / 20) * Math.SQRT2;
  const s = Math.max(0, Math.floor(startSec * rate));
  const e = Math.min(buf.length, Math.floor(endSec * rate));
  for (let i = s; i < e; i++) buf[i] += amp * Math.sin((2 * Math.PI * freq * i) / rate);
}

function addRoomNoise(buf: Float32Array, dbFs: number, seed = 42) {
  const amp = 10 ** (dbFs / 20) * Math.sqrt(3);
  let x = seed >>> 0;
  for (let i = 0; i < buf.length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    buf[i] += ((x / 0xffffffff) * 2 - 1) * amp;
  }
}

function speechStream(durationSec: number, dbFs = -22) {
  return customStream(durationSec, (buf, rate) => addTone(buf, rate, 0, durationSec, dbFs, 220));
}

const chunkTarget = '0123456789abcdef01234567';

describe('chunked voice dictation jobs (T-359)', () => {
  it('starts recognizing before stop, caps inflight at 2, preserves order and repeated words for strict 5+5+4 s', async () => {
    const b = bench();
    const audio = speechStream(14);
    const h = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);

    // Push 14 s before stop: chunks 0 (5 s) and 1 (5 s) start before finish(), never >2 in flight
    audio.pushUpTo(5.1);
    h.feed(audio.source);
    await tick();
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0].chunk).toEqual({ target: chunkTarget });
    expect(b.jobs.slot('chat:s1').chunked).toEqual({ sent: 1, inflight: 1, done: 0, stopped: false, stoppedEarly: false });

    audio.pushUpTo(10.1);
    h.feed(audio.source);
    audio.pushUpTo(14);
    h.feed(audio.source);
    await tick();
    expect(b.calls).toHaveLength(2);
    expect(b.jobs.slot('chat:s1').chunked).toEqual({ sent: 2, inflight: 2, done: 0, stopped: false, stoppedEarly: false });

    // User presses ↑ and leaves the chat before answers return
    h.finish(audio.fullBlob(), 'send', b.keep);
    await tick();
    // Tail chunk 2 waits for one of the 2 active slots to free
    expect(b.calls).toHaveLength(2);

    // Chunk 1 finishes BEFORE chunk 0 (out of order); repeated boundary word «да» must be kept
    b.calls[1].answer('да один');
    await tick();
    expect(b.calls).toHaveLength(3);
    const sizes = await Promise.all(b.calls.map(async (c) => wavSampleCount(await c.audio.arrayBuffer())));
    expect(sizes).toEqual([80_000, 80_000, 64_000]);

    b.calls[2].answer('два');
    await tick();
    // Not delivered yet because chunk 0 is still running
    expect(b.kept).toEqual([]);

    b.calls[0].answer('первый да');
    await tick();
    // Delivered once, in strict order 0 → 1 → 2, with «да да» preserved, to keep with then='send'
    expect(b.kept).toEqual([['первый да да один два', 'send']]);
    expect(b.jobs.slot('chat:s1').busy).toBeNull();
  });

  it('queues strict chunks incrementally above 2 without merging into a bigger tail', async () => {
    const b = bench();
    const audio = speechStream(22);
    const h = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);

    // Feed gradually while the first two chunks stay busy: must still slice 5+5+5+5+2 s, never 5+5+12 s
    for (let sec = 0.5; sec <= 22; sec += 0.5) {
      audio.pushUpTo(sec);
      h.feed(audio.source);
      await tick();
      expect(b.calls.length).toBeLessThanOrEqual(2);
    }
    expect(b.calls).toHaveLength(2);

    h.finish(audio.fullBlob(), 'field', b.keep);
    await tick();
    expect(b.calls).toHaveLength(2);

    const sizes: number[] = [];
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(b.calls[i].id);
      sizes.push(wavSampleCount(await b.calls[i].audio.arrayBuffer()));
      b.calls[i].answer(`c${i}`);
      await tick();
    }
    expect(new Set(ids).size).toBe(5);
    expect(sizes).toEqual([80_000, 80_000, 80_000, 80_000, 32_000]);
    expect(b.kept).toEqual([['c0 c1 c2 c3 c4', 'field']]);
  });

  it('retries only missing/failed chunks under their original ids without re-sending succeeded chunks', async () => {
    const b = bench();
    const audio = speechStream(14);
    const h = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);

    audio.pushUpTo(10);
    h.feed(audio.source);
    await tick();
    expect(b.calls).toHaveLength(2);
    const id0 = b.calls[0].id;
    const id1 = b.calls[1].id;

    // Chunk 0 succeeds, chunk 1 fails transiently (502)
    b.calls[0].answer('начало');
    b.calls[1].refuse(502, 'сервер не ответил');
    await tick();

    // Recording stops: chunk 2 tail is created, NO partial send to chat
    h.finish(audio.fullBlob(), 'send', b.keep);
    await tick();
    expect(b.kept).toEqual([]);
    expect(b.jobs.slot('chat:s1').problem).toMatchObject({ retry: true, retryWhole: true, settings: false });
    expect(b.calls).toHaveLength(2);

    // Retry re-sends ONLY chunk 1 (same id1) and pending tail chunk 2; chunk 0 is never re-sent
    b.jobs.retry('chat:s1', b.keep);
    await tick();
    expect(b.calls).toHaveLength(4);
    expect(b.calls[2].id).toBe(id1);
    expect(b.calls[2].id).not.toBe(id0);
    expect(b.calls[3].id).not.toBe(id0);
    expect(b.calls[3].id).not.toBe(id1);

    b.calls[2].answer('середина');
    b.calls[3].answer('конец');
    await tick();
    expect(b.kept).toEqual([['начало середина конец', 'send']]);
  });

  it('runs one automatic whole-recording fallback on empty first chunk when recording finishes, preserving then/keep and showing banner only if fallback also fails (T-388)', async () => {
    const b = bench();
    const audio = speechStream(12);
    const h = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);

    // Chunk 0 returns empty while recording is still ongoing: stops early sends immediately without showing a banner
    audio.pushUpTo(5.2);
    h.feed(audio.source);
    await tick();
    b.calls[0].answer('   ');
    await tick();
    expect(b.jobs.slot('chat:s1').chunked?.stoppedEarly).toBe(true);
    expect(b.jobs.slot('chat:s1').problem).toBeNull();

    // User keeps speaking to 12 s and presses ↑ (send) while leaving the field
    audio.pushUpTo(12);
    h.feed(audio.source);
    h.finish(audio.fullBlob(), 'send', b.keep);
    await tick();
    // Strictly one automatic whole-recording fallback fires under a brand new id with fallback+target, no banner yet
    expect(b.kept).toEqual([]);
    expect(b.jobs.slot('chat:s1').busy).toBe('send');
    expect(b.jobs.slot('chat:s1').problem).toBeNull();
    expect(b.calls).toHaveLength(2);
    expect(b.calls[1].chunk).toEqual({ target: chunkTarget, fallback: true });
    expect(b.calls[1].id).not.toBe(b.calls[0].id);
    expect(wavSampleCount(await b.calls[1].audio.arrayBuffer())).toBe(12 * 16_000);

    // When automatic fallback succeeds, complete text is delivered via keep with original then='send' and zero banner
    b.advance(1850);
    b.calls[1].answer('полный текст');
    await tick();
    expect(b.kept).toEqual([['полный текст', 'send']]);
    expect(b.jobs.slot('chat:s1').problem).toBeNull();
    expect(b.events.map((e) => [e.kind, e.outcome ?? e.may_speak])).toEqual([
      ['empty_chunk', true],
      ['auto_fallback_whole', 'started'],
      ['auto_fallback_whole', 'ok'],
      ['dictation_summary', 'ok'],
    ]);
    // Acoustic metrics are attached to both empty_chunk and auto_fallback_whole, and summary reports wait_ms & fallback_used (T-411)
    expect(b.events[0]).toMatchObject({
      kind: 'empty_chunk',
      active_ms: 5000,
      max_run_ms: 5000,
    });
    expect(typeof b.events[0].peak_db).toBe('number');
    expect(typeof b.events[0].threshold_db).toBe('number');
    expect(b.events[1]).toMatchObject({
      kind: 'auto_fallback_whole',
      outcome: 'started',
      active_ms: 5000,
      max_run_ms: 5000,
    });
    expect(b.events[3]).toMatchObject({
      kind: 'dictation_summary',
      outcome: 'ok',
      chunks_sent: 1,
      chunks_skipped: 0,
      duration_ms: 12_000,
      wait_ms: 1850,
      tail_skipped: false,
      fallback_used: true,
      pause_split: false,
    });
  });

  it('stops early sending on 429, keeps the remainder for retry so full text is delivered without loss', async () => {
    const b = bench();
    const audio = speechStream(14);
    const h = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    audio.pushUpTo(5.2);
    h.feed(audio.source);
    await tick();
    const id0 = b.calls[0].id;
    b.calls[0].refuse(429, 'ChatGPT просит подождать', { code: 'chunk_rate_limited' });
    await tick();
    expect(b.jobs.slot('chat:s1').chunked?.stoppedEarly).toBe(true);

    // User keeps talking to 14 s and presses ↑: remainder must NOT be sent early, nor lose strict 5+5+4 s boundaries on retry
    audio.pushUpTo(14);
    h.feed(audio.source);
    await tick();
    expect(b.calls).toHaveLength(1);
    h.finish(audio.fullBlob(), 'send', b.keep);
    await tick();
    expect(b.calls).toHaveLength(1);
    expect(b.kept).toEqual([]);
    expect(b.jobs.slot('chat:s1').problem).toMatchObject({ retry: true, retryWhole: true, settings: false });

    // Retry re-sends chunk 0 (same id0) AND strict remaining chunks 5 s + 4 s
    b.jobs.retry('chat:s1', b.keep);
    await tick();
    expect(b.calls).toHaveLength(3);
    expect(b.calls[1].id).toBe(id0);
    expect(wavSampleCount(await b.calls[1].audio.arrayBuffer())).toBe(80_000);
    expect(wavSampleCount(await b.calls[2].audio.arrayBuffer())).toBe(80_000);
    b.calls[1].answer('первая');
    b.calls[2].answer('вторая');
    await tick();
    expect(b.calls).toHaveLength(4);
    expect(wavSampleCount(await b.calls[3].audio.arrayBuffer())).toBe(64_000);
    b.calls[3].answer('третья');
    await tick();
    expect(b.kept).toEqual([['первая вторая третья', 'send']]);
  });

  it('limits automatic whole-recording fallback to strictly one try and keeps manual retryWhole if fallback returns empty (T-388)', async () => {
    const b = bench();
    const audio = speechStream(6);
    const h = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    audio.pushUpTo(5.2);
    h.feed(audio.source);
    await tick();
    b.calls[0].answer('   ');
    await tick();
    // Immediately shows stoppedEarly while recording continues
    expect(b.jobs.slot('chat:s1').chunked?.stoppedEarly).toBe(true);
    h.finish(audio.fullBlob(), 'field', b.keep);
    await tick();
    // One automatic fallback fires
    expect(b.calls).toHaveLength(2);
    expect(b.calls[1].chunk).toEqual({ target: chunkTarget, fallback: true });
    // Fallback ALSO returns empty → strictly NO second auto-retry; error banner appears with retryWhole
    b.calls[1].answer('   ');
    await tick();
    expect(b.calls).toHaveLength(2);
    expect(b.jobs.slot('chat:s1').busy).toBeNull();
    expect(b.jobs.slot('chat:s1').problem).toEqual({
      text: EMPTY_FALLBACK_WORDS,
      retry: false,
      retryWhole: true,
      settings: false,
    });
    expect(EMPTY_CHUNK_WORDS.length).toBeGreaterThan(0);

    // Explicit manual retryWhole still works under a fresh non-fallback id
    b.jobs.retryWhole('chat:s1', b.keep);
    await tick();
    expect(b.calls).toHaveLength(3);
    expect(b.calls[2].chunk).toBeUndefined();
    b.calls[2].answer('распознано вручную');
    await tick();
    expect(b.kept).toEqual([['распознано вручную', 'field']]);

    // Single full chunk (3 s) returning empty also performs exactly one auto-fallback then shows retryWhole if still empty
    const audio2 = speechStream(3);
    const h2 = b.jobs.beginChunked('chat:s2', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    h2.finish(audio2.fullBlob(), 'field', b.keep);
    await tick();
    expect(b.calls).toHaveLength(4);
    b.calls[3].answer('');
    await tick();
    expect(b.calls).toHaveLength(5);
    expect(b.calls[4].chunk).toEqual({ target: chunkTarget, fallback: true });
    b.calls[4].answer('');
    await tick();
    expect(b.calls).toHaveLength(5);
    expect(b.jobs.slot('chat:s2').problem).toMatchObject({ text: EMPTY_FALLBACK_WORDS, retry: false, retryWhole: true });
  });

  it('does not let a stale deferred wait() wake up after manual retry() (generation check)', async () => {
    const calls: Call[] = [];
    const deferredWaits: Array<() => void> = [];
    const page = { hidden: false, onVisibility: null as (() => void) | null };
    let n = 0;
    const jobs = createVoiceJobs({
      transcribe: (audio, signal, id, chunk) =>
        new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
          calls.push({
            id,
            audio,
            signal,
            chunk,
            answer: (text) => resolve({ text }),
            refuse: (status, message, body) => reject(Object.assign(new Error(message), { status, body })),
          });
        }),
      toWav: async (b) => b,
      hidden: () => page.hidden,
      onVisibility: (fn) => (page.onVisibility = fn),
      wait: () => new Promise<void>((r) => deferredWaits.push(r)),
      newId: () => `gen-${String(++n).padStart(8, '0')}`,
    });
    const audio = speechStream(10.2);
    const h = jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: false, target: chunkTarget });
    audio.pushUpTo(10.2);
    h.feed(audio.source);
    await tick();
    // Chunk 0 drops while hidden and enters d.wait(); chunk 1 gets 409 auth error stopping early sends
    page.hidden = true;
    calls[0].refuse(0, 'обрыв');
    await tick();
    page.hidden = false;
    page.onVisibility?.();
    await tick();
    expect(deferredWaits).toHaveLength(1);
    calls[1].refuse(409, 'войди заново');
    await tick();
    h.finish(audio.fullBlob(), 'field');
    await tick();
    // Manual retry starts a new generation; waking the stale wait() from gen 0 must NOT launch an extra request
    jobs.retry('chat:s1');
    await tick();
    const afterRetry = calls.length;
    deferredWaits[0]();
    await tick();
    await tick();
    expect(calls.length).toBe(afterRetry);
  });

  it('does not fire deferred visibility retry after earlyStopped, and releases slot if final WAV read fails', async () => {
    const b = bench();
    const audio = speechStream(12);
    const h = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    audio.pushUpTo(10.2);
    h.feed(audio.source);
    await tick();
    expect(b.calls).toHaveLength(2);

    // Chunk 0 drops while hidden and waits to wake up; chunk 1 gets 429 stopping early sends
    b.setHidden(true);
    b.calls[0].refuse(0, 'сервер недоступен');
    await tick();
    b.calls[1].refuse(429, 'ChatGPT просит подождать', { code: 'chunk_rate_limited' });
    await tick();
    b.setHidden(false);
    await tick();
    await tick();
    expect(b.calls).toHaveLength(2);

    h.finish(audio.fullBlob(), 'field', b.keep);
    await tick();
    expect(b.jobs.slot('chat:s1').busy).toBeNull();

    // Failing fullBlob.arrayBuffer() frees the job and keeps retryWhole
    const badAudio = speechStream(6);
    const h2 = b.jobs.beginChunked('chat:s2', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    const badBlob = {
      type: 'audio/wav',
      arrayBuffer: async () => {
        throw new Error('чтение не удалось');
      },
    } as unknown as Blob;
    h2.finish(badBlob, 'field', b.keep);
    await tick();
    expect(b.jobs.slot('chat:s2').busy).toBeNull();
    expect(b.jobs.slot('chat:s2').problem).toMatchObject({ retry: false, retryWhole: true, settings: false });
    expect(badAudio.stream.samples).toBe(0);
  });

  it('stops early sending on target change without auto-sending remainder, preserves original keep on retry, and cancel drops late replies', async () => {
    const b = bench();
    const audio = speechStream(14);
    const h = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    audio.pushUpTo(10);
    h.feed(audio.source);
    await tick();
    expect(b.calls).toHaveLength(2);

    b.calls[0].refuse(409, 'маршрут изменился', { code: 'chunk_target_changed' });
    await tick();
    expect(b.calls[1].signal.aborted).toBe(true);
    h.finish(audio.fullBlob(), 'send', b.keep);
    await tick();
    expect(b.calls).toHaveLength(2);
    expect(b.kept).toEqual([]);
    expect(b.jobs.slot('chat:s1').problem).toMatchObject({ retry: false, retryWhole: true, settings: false });

    // Cancel aborts active chunk and ignores late answer
    const audio2 = speechStream(10);
    const h2 = b.jobs.beginChunked('chat:s2', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    audio2.pushUpTo(6);
    h2.feed(audio2.source);
    await tick();
    expect(b.calls).toHaveLength(3);
    b.jobs.cancel('chat:s2');
    expect(b.calls[2].signal.aborted).toBe(true);
    b.calls[2].answer('поздно');
    await tick();
    expect(b.kept).toEqual([]);

    // Retry keeps the original `keep` handler captured at ↑ even if a newer keep is passed (6 s strict → 5 s + 1 s)
    const audio3 = speechStream(6);
    const firstKeep: Array<[string, VoiceThen]> = [];
    const secondKeep: Array<[string, VoiceThen]> = [];
    const h3 = b.jobs.beginChunked('chat:s3', { seconds: 5, pauseSplit: false, target: chunkTarget });
    h3.finish(audio3.fullBlob(), 'send', (w, t) => firstKeep.push([w, t]));
    await tick();
    expect(b.calls).toHaveLength(5);
    b.calls[3].refuse(502, 'временно');
    b.calls[4].answer('финал');
    await tick();
    b.jobs.retry('chat:s3', (w, t) => secondKeep.push([w, t]));
    await tick();
    expect(b.calls).toHaveLength(6);
    b.calls[5].answer('ок');
    await tick();
    expect(firstKeep).toEqual([['ок финал', 'send']]);
    expect(secondKeep).toEqual([]);
  });

  it('keeps continuous 14 s speech as one chunk when pauseSplit=true', async () => {
    const b = bench();
    const audio = speechStream(14);
    const h = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: true, target: chunkTarget }, b.keep);
    audio.pushUpTo(14);
    h.feed(audio.source);
    await tick();
    expect(b.calls).toHaveLength(0);

    h.finish(audio.fullBlob(), 'field', b.keep);
    await tick();
    expect(b.calls).toHaveLength(1);
    expect(wavSampleCount(await b.calls[0].audio.arrayBuffer())).toBe(14 * 16_000);
    b.calls[0].answer('целая запись');
    await tick();
    expect(b.kept).toEqual([['целая запись', 'field']]);
  });

  it('re-asks inflight chunk with the same id when page returns from hidden', async () => {
    const b = bench();
    const audio = speechStream(6);
    const h = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    audio.pushUpTo(5.2);
    h.feed(audio.source);
    await tick();
    const id0 = b.calls[0].id;
    b.setHidden(true);
    expect(b.calls[0].signal.aborted).toBe(false);
    b.setHidden(false);
    expect(b.calls[0].signal.aborted).toBe(true);
    await tick();
    expect(b.calls[1].id).toBe(id0);
    b.calls[1].answer('первая');
    h.finish(audio.fullBlob(), 'field', b.keep);
    await tick();
    b.calls[2].answer('хвост');
    await tick();
    expect(b.kept).toEqual([['первая хвост', 'field']]);
  });

  it('skips room-noise and short-click final tail after pause cut without sending a tail request or breaking recognized chunks (T-388)', async () => {
    const b = bench();
    // Live case: 10 s speech + pause cut + 350 ms room-noise tail with 25 ms tap/click
    const audio = customStream(10.6, (buf, rate) => {
      addRoomNoise(buf, -42, 77);
      addTone(buf, rate, 0, 10.0, -20, 220);
      addTone(buf, rate, 10.45, 10.475, -10, 900);
    });
    const h = b.jobs.beginChunked('chat:s1', { seconds: 10, pauseSplit: true, target: chunkTarget }, b.keep);
    audio.pushUpTo(10.4);
    h.feed(audio.source);
    await tick();
    // Chunk 0 cut at midpoint of final pause and dispatched
    expect(b.calls).toHaveLength(1);
    b.calls[0].answer('длинная фраза без обрыва');
    await tick();

    // User finishes after a short room-noise + tap tail and presses ↑
    audio.pushUpTo(10.6);
    h.finish(audio.fullBlob(), 'send', b.keep);
    await tick();

    // Zero extra request sent for the empty/click tail; chunk 0 delivered immediately with then='send'
    expect(b.calls).toHaveLength(1);
    expect(b.kept).toEqual([['длинная фраза без обрыва', 'send']]);
    expect(b.jobs.slot('chat:s1').problem).toBeNull();
    expect(b.events).toHaveLength(2);
    expect(b.events[0]).toMatchObject({
      kind: 'tail_skipped',
      chunk_index: 1,
      pause_split: true,
      reason: 'click',
    });
    expect(b.events[1]).toMatchObject({
      kind: 'dictation_summary',
      outcome: 'ok',
      chunks_sent: 1,
      chunks_skipped: 0,
      tail_skipped: true,
      fallback_used: false,
      pause_split: true,
    });
  });

  it('skips silent intermediate chunks and noise tail in strict mode (pauseSplit=false) without sending silent audio to ChatGPT (T-388, T-411)', async () => {
    const b = bench();
    // 0–5 s speech, 5–10 s room noise only, 10–11.2 s room noise tail
    const audio = customStream(11.2, (buf, rate) => {
      addRoomNoise(buf, -42, 88);
      addTone(buf, rate, 0, 4.9, -20, 220);
    });
    const h = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    audio.pushUpTo(5.1);
    h.feed(audio.source);
    await tick();
    audio.pushUpTo(10.1);
    h.feed(audio.source);
    await tick();
    // Middle 5–10 s room-noise chunk is skipped locally — only chunk #0 is dispatched
    expect(b.calls).toHaveLength(1);
    expect(b.events.some((e) => e.kind === 'chunk_skipped' && e.chunk_index === 1 && e.pause_split === false)).toBe(true);

    h.finish(audio.fullBlob(), 'field', b.keep);
    await tick();
    // Tail (10–11.2 s) skipped without a 2nd request
    expect(b.calls).toHaveLength(1);
    expect(b.events.some((e) => e.kind === 'tail_skipped' && e.chunk_index === 2 && e.pause_split === false)).toBe(true);

    b.advance(640);
    b.calls[0].answer('только начало');
    await tick();
    expect(b.calls).toHaveLength(1);
    expect(b.kept).toEqual([['только начало', 'field']]);
    expect(b.events.some((e) => e.kind === 'dictation_summary' && e.outcome === 'ok' && e.chunks_sent === 1 && e.chunks_skipped === 1 && e.tail_skipped === true && e.wait_ms === 640)).toBe(true);
  });

  it('triggers one-time auto-fallback after finish() when tail with real speech returns empty, and delivers to field or draft (T-388)', async () => {
    const b = bench();
    b.jobs.attach('chat:s1', b.field);
    // 0–5 s speech + pause + 250 ms real trailing word at 5.5–5.75 s
    const audio = customStream(5.8, (buf, rate) => {
      addRoomNoise(buf, -42, 91);
      addTone(buf, rate, 0, 5.0, -20, 220);
      addTone(buf, rate, 5.5, 5.75, -22, 260);
    });
    const h = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: true, target: chunkTarget }, b.keep);
    audio.pushUpTo(5.4);
    h.feed(audio.source);
    await tick();
    expect(b.calls).toHaveLength(1);
    b.calls[0].answer('первая часть');
    await tick();

    h.finish(audio.fullBlob(), 'field', b.keep);
    await tick();
    // Tail has real speech → sent as chunk 1
    expect(b.calls).toHaveLength(2);
    // ChatGPT returns empty on chunk 1 → auto-fallback sends full WAV once under a new id
    b.calls[1].answer('');
    await tick();
    expect(b.calls).toHaveLength(3);
    expect(b.calls[2].chunk).toEqual({ target: chunkTarget, fallback: true });
    expect(b.calls[2].id).not.toBe(b.calls[0].id);
    expect(b.calls[2].id).not.toBe(b.calls[1].id);
    expect(b.jobs.slot('chat:s1').busy).toBe('field');
    expect(b.jobs.slot('chat:s1').problem).toBeNull();

    b.calls[2].answer('первая часть да');
    await tick();
    expect(b.got).toEqual([['первая часть да', 'field']]);
    expect(b.jobs.slot('chat:s1').busy).toBeNull();
  });

  it('respects cancellation, 429 and target/settings changes around auto-fallback (T-388)', async () => {
    const b = bench();

    // 1. Cancel BEFORE finish() prevents auto-fallback from firing
    const a1 = speechStream(8);
    const h1 = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    a1.pushUpTo(5.2);
    h1.feed(a1.source);
    await tick();
    b.calls[0].answer('');
    await tick();
    b.jobs.cancel('chat:s1');
    h1.finish(a1.fullBlob(), 'send', b.keep);
    await tick();
    expect(b.calls).toHaveLength(1);

    // 2. Cancel WHILE auto-fallback is in flight aborts it and drops late reply
    const a2 = speechStream(6);
    const h2 = b.jobs.beginChunked('chat:s2', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    a2.pushUpTo(5.2);
    h2.feed(a2.source);
    await tick();
    b.calls[1].answer('');
    await tick();
    h2.finish(a2.fullBlob(), 'send', b.keep);
    await tick();
    expect(b.calls).toHaveLength(3);
    expect(b.calls[2].chunk).toEqual({ target: chunkTarget, fallback: true });
    b.jobs.cancel('chat:s2');
    expect(b.calls[2].signal.aborted).toBe(true);
    b.calls[2].answer('слишком поздно');
    await tick();
    expect(b.kept).toEqual([]);
    expect(b.events.some((e) => e.kind === 'auto_fallback_whole' && e.outcome === 'cancelled')).toBe(true);

    // 3. 429 on chunk 0 followed by empty chunk 1 must NOT trigger auto-fallback
    const a3 = speechStream(11);
    const h3 = b.jobs.beginChunked('chat:s3', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    a3.pushUpTo(10.2);
    h3.feed(a3.source);
    await tick();
    expect(b.calls).toHaveLength(5);
    b.calls[3].refuse(429, 'ChatGPT просит подождать', { code: 'chunk_rate_limited' });
    await tick();
    b.calls[4].answer('');
    await tick();
    h3.finish(a3.fullBlob(), 'send', b.keep);
    await tick();
    // Still 5 calls total — 429 kept, no auto-fallback launched
    expect(b.calls).toHaveLength(5);
    expect(b.jobs.slot('chat:s3').problem).toMatchObject({ retry: true, retryWhole: true });

    // 4. Target/settings change during auto-fallback (409 chunk_target_changed) stops cleanly and keeps explicit retryWhole
    const a4 = speechStream(6);
    const h4 = b.jobs.beginChunked('chat:s4', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    a4.pushUpTo(5.2);
    h4.feed(a4.source);
    await tick();
    b.calls[5].answer('');
    await tick();
    h4.finish(a4.fullBlob(), 'send', b.keep);
    await tick();
    expect(b.calls).toHaveLength(7);
    b.calls[6].refuse(409, 'маршрут или учётная запись изменились → ранняя отправка остановлена', { code: 'chunk_target_changed' });
    await tick();
    expect(b.calls).toHaveLength(7);
    expect(b.jobs.slot('chat:s4').problem).toMatchObject({ retry: false, retryWhole: true, settings: false });
    expect(b.events.some((e) => e.kind === 'auto_fallback_whole' && e.outcome === 'refused' && e.code === 'chunk_target_changed')).toBe(true);

    // 5. Fallback 429/502 error does NOT auto-retry a second time
    const a5 = speechStream(6);
    const h5 = b.jobs.beginChunked('chat:s5', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    a5.pushUpTo(5.2);
    h5.feed(a5.source);
    await tick();
    b.calls[7].answer('');
    await tick();
    h5.finish(a5.fullBlob(), 'field', b.keep);
    await tick();
    expect(b.calls).toHaveLength(9);
    b.calls[8].refuse(429, 'ChatGPT просит подождать', { code: 'chunk_rate_limited' });
    await tick();
    expect(b.calls).toHaveLength(9);
    expect(b.jobs.slot('chat:s5').problem).toMatchObject({ retry: true, settings: false });
    expect(b.events.some((e) => e.kind === 'auto_fallback_whole' && e.outcome === 'error' && e.status === 429)).toBe(true);
  });

  it('skips silent intermediate chunks in both live feed and finish() strict loop while preserving full WAV and buffer coverage (T-411)', async () => {
    const b = bench();
    // 0–5 s speech, 5–10 s room noise only, 10–15 s speech, 15–16 s room noise tail
    const makeAudio = () =>
      customStream(16.0, (buf, rate) => {
        addRoomNoise(buf, -44, 61);
        addTone(buf, rate, 0, 4.8, -26, 220);
        addTone(buf, rate, 10.2, 14.8, -26, 240);
      });

    // 1. Live feed path (scheduleFromSource) skips 5–10 s and sends only #0 and #2
    const a1 = makeAudio();
    const h1 = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    for (const sec of [5.1, 10.1, 15.1]) {
      a1.pushUpTo(sec);
      h1.feed(a1.source);
      await tick();
    }
    expect(b.calls).toHaveLength(2);
    expect(b.calls[0].id).toMatch(/_c000$/);
    expect(b.calls[1].id).toMatch(/_c002$/);
    h1.finish(a1.fullBlob(), 'send', b.keep);
    await tick();
    expect(b.calls).toHaveLength(2);
    b.calls[0].answer('первая фраза');
    b.calls[1].answer('вторая фраза');
    await tick();
    expect(b.kept).toEqual([['первая фраза вторая фраза', 'send']]);
    expect(b.events.some((e) => e.kind === 'chunk_skipped' && e.chunk_index === 1 && e.reason === 'noise')).toBe(true);
    expect(b.events.some((e) => e.kind === 'tail_skipped' && e.chunk_index === 3 && e.reason === 'noise')).toBe(true);
    expect(
      b.events.some(
        (e) =>
          e.kind === 'dictation_summary' &&
          e.outcome === 'ok' &&
          e.chunks_sent === 2 &&
          e.chunks_skipped === 1 &&
          e.tail_skipped === true &&
          e.fallback_used === false,
      ),
    ).toBe(true);

    // 2. Direct finish() strict loop (without prior feed) skips 5–10 s too, and preserves full 16 s WAV for auto-fallback
    const a2 = makeAudio();
    const callsBefore = b.calls.length;
    const h2 = b.jobs.beginChunked('chat:s2', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    h2.finish(a2.fullBlob(), 'field', b.keep);
    await tick();
    expect(b.calls.length - callsBefore).toBe(2);
    expect(b.calls[callsBefore].id).toMatch(/_c000$/);
    expect(b.calls[callsBefore + 1].id).toMatch(/_c002$/);
    // Chunk #2 returns empty → auto-fallback still sends the COMPLETE 16 s WAV (including the skipped 5–10 s span)
    b.calls[callsBefore].answer('первая');
    b.calls[callsBefore + 1].answer('');
    await tick();
    expect(b.calls.length - callsBefore).toBe(3);
    const fbCall = b.calls[callsBefore + 2];
    expect(fbCall.chunk).toEqual({ target: chunkTarget, fallback: true });
    expect(wavSampleCount(await fbCall.audio.arrayBuffer())).toBe(16 * 16_000);
    fbCall.answer('первая и вторая целиком');
    await tick();
    expect(b.kept.at(-1)).toEqual(['первая и вторая целиком', 'field']);

    // 3. Pure silent strict recording sends zero requests to ChatGPT and reports NOT_HEARD
    const a3 = customStream(12.0, () => {});
    const callsBefore3 = b.calls.length;
    const h3 = b.jobs.beginChunked('chat:s3', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    a3.pushUpTo(5.1);
    h3.feed(a3.source);
    a3.pushUpTo(10.1);
    h3.feed(a3.source);
    h3.finish(a3.fullBlob(), 'field', b.keep);
    await tick();
    expect(b.calls.length - callsBefore3).toBe(0);
    expect(b.jobs.slot('chat:s3').problem).toEqual({ text: NOT_HEARD, retry: false, settings: false });
    expect(
      b.events.some((e) => e.kind === 'dictation_summary' && e.outcome === 'empty' && e.chunks_sent === 0 && e.chunks_skipped === 2),
    ).toBe(true);
  });

  it('does not cut or trigger auto-fallback during a long −44 dB pause with a 90 ms breath in pause mode (T-411)', async () => {
    const b = bench();
    // 0–10 s speech (−26 dB), 10–22 s −44 dB room noise with 90 ms breath at 15 s, 22–24.5 s speech (−26 dB), 24.5–25 s pause
    const audio = customStream(25.0, (buf, rate) => {
      addRoomNoise(buf, -44, 71);
      addTone(buf, rate, 0, 10.0, -26, 220);
      addTone(buf, rate, 15.0, 15.09, -28, 350);
      addTone(buf, rate, 22.0, 24.5, -26, 240);
    });
    const h = b.jobs.beginChunked('chat:s1', { seconds: 10, pauseSplit: true, target: chunkTarget }, b.keep);
    for (let sec = 1.0; sec <= 22.0; sec += 1.0) {
      audio.pushUpTo(sec);
      h.feed(audio.source);
      await tick();
    }
    // Only chunk #0 (0–10.15 s) was sent; the 12 s pause with room noise + 90 ms breath produced zero false chunks
    expect(b.calls).toHaveLength(1);
    b.calls[0].answer('начало длинной диктовки');
    await tick();

    audio.pushUpTo(25.0);
    h.feed(audio.source);
    await tick();
    // Chunk #1 cut inside 24.5–25.0 s pause after real speech resumed
    expect(b.calls).toHaveLength(2);
    h.finish(audio.fullBlob(), 'send', b.keep);
    await tick();
    b.advance(920);
    b.calls[1].answer('продолжение после раздумья');
    await tick();
    expect(b.calls).toHaveLength(2);
    expect(b.kept).toEqual([['начало длинной диктовки продолжение после раздумья', 'send']]);
    expect(b.events.some((e) => e.kind === 'auto_fallback_whole')).toBe(false);
    expect(
      b.events.some(
        (e) =>
          e.kind === 'dictation_summary' &&
          e.outcome === 'ok' &&
          e.chunks_sent === 2 &&
          e.chunks_skipped === 0 &&
          e.tail_skipped === true &&
          e.fallback_used === false &&
          e.wait_ms === 920 &&
          e.duration_ms === 25_000,
      ),
    ).toBe(true);
  });

  it('keeps local chunks, auto-fallback, retryWhole and cancellation strictly on the local route (T-413)', async () => {
    const b = bench();
    const localChunkTarget = '03aaaaaaaaaaaaaaaaaaaaaa';
    const localWhole = { local: true, target: 'pinned-local-whole' };

    // 1. Strict 10 s interval dispatches chunks during speech on the local route and assembles remainder in order
    const audio = speechStream(23);
    const h = b.jobs.beginChunked(
      'chat:loc1',
      { seconds: 10, pauseSplit: false, target: localChunkTarget, local: true, whole: localWhole },
      b.keep,
    );
    audio.pushUpTo(10.5);
    h.feed(audio.source);
    await tick();
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0].chunk).toEqual({ target: localChunkTarget, chunk: true, local: true });
    expect(b.jobs.slot('chat:loc1').chunked).toMatchObject({ sent: 1, inflight: 1, local: true });

    // Page hide/show re-asks same local chunk id WITHOUT cancelling it on QED ASR
    b.setHidden(true);
    b.setHidden(false);
    await tick();
    expect(b.cancelledLocal).toEqual([]);
    expect(b.calls).toHaveLength(2);
    expect(b.calls[1].id).toBe(b.calls[0].id);
    expect(b.calls[1].chunk).toEqual({ target: localChunkTarget, chunk: true, local: true });

    audio.pushUpTo(20.5);
    h.feed(audio.source);
    await tick();
    expect(b.calls).toHaveLength(3);
    expect(b.calls[2].chunk).toEqual({ target: localChunkTarget, chunk: true, local: true });

    // Finish slices 3 s tail; out-of-order replies assemble strictly in order
    h.finish(audio.fullBlob(), 'send', b.keep);
    await tick();
    b.calls[2].answer('вторая');
    await tick();
    expect(b.calls).toHaveLength(4);
    expect(b.calls[3].chunk).toEqual({ target: localChunkTarget, chunk: true, local: true });
    b.calls[3].answer('третья');
    b.calls[1].answer('первая');
    await tick();
    expect(b.kept).toEqual([['первая вторая третья', 'send']]);

    // 2. Empty speech chunk triggers local auto-fallback and cancels aborted inflight sibling chunk on PC
    const a2 = speechStream(21);
    const cStart = b.calls.length;
    const h2 = b.jobs.beginChunked(
      'chat:loc2',
      { seconds: 10, pauseSplit: false, target: localChunkTarget, local: true, whole: localWhole },
      b.keep,
    );
    a2.pushUpTo(20.5);
    h2.feed(a2.source);
    await tick();
    expect(b.calls.length - cStart).toBe(2);
    const siblingId = b.calls[cStart + 1].id;
    b.calls[cStart].answer('');
    await tick();
    expect(b.cancelledLocal).toContain(siblingId);

    h2.finish(a2.fullBlob(), 'field', b.keep);
    await tick();
    expect(b.calls.length - cStart).toBe(3);
    expect(b.calls[cStart + 2].chunk).toEqual({ target: localChunkTarget, fallback: true, local: true });
    b.calls[cStart + 2].answer('полный локальный текст');
    await tick();
    expect(b.kept.at(-1)).toEqual(['полный локальный текст', 'field']);

    // 3. Cancel during local chunking cancels every inflight chunk on QED ASR
    b.cancelledLocal.length = 0;
    const a3 = speechStream(12);
    const h3 = b.jobs.beginChunked(
      'chat:loc3',
      { seconds: 10, pauseSplit: false, target: localChunkTarget, local: true, whole: localWhole },
      b.keep,
    );
    a3.pushUpTo(10.5);
    h3.feed(a3.source);
    await tick();
    const activeId = b.calls.at(-1)!.id;
    b.jobs.cancel('chat:loc3');
    expect(b.cancelledLocal).toEqual([activeId]);

    // 4. Explicit retryWhole after chunk_disabled preserves pinned local whole route
    const a4 = speechStream(12);
    const h4 = b.jobs.beginChunked(
      'chat:loc4',
      { seconds: 10, pauseSplit: false, target: localChunkTarget, local: true, whole: localWhole },
      b.keep,
    );
    a4.pushUpTo(10.5);
    h4.feed(a4.source);
    await tick();
    b.calls.at(-1)!.refuse(409, 'распознавание по частям выключено → ранняя отправка остановлена', { code: 'chunk_disabled' });
    await tick();
    h4.finish(a4.fullBlob(), 'field', b.keep);
    await tick();
    b.jobs.retryWhole('chat:loc4', b.keep);
    await tick();
    expect(b.calls.at(-1)!.chunk).toEqual(localWhole);
  });

  it('commits full WAV via onArchiveChunked only when archive is enabled and chunked dictation succeeds (T-421)', async () => {
    const b = bench();
    const target = '03bbbbbbbbbbbbbbbbbbbbbb';

    // 1. Archive disabled: successful chunked dictation does NOT call onArchiveChunked
    const aOff = speechStream(12);
    const hOff = b.jobs.beginChunked('chat:arch-off', { seconds: 10, pauseSplit: false, target, archive: false }, b.keep);
    aOff.pushUpTo(10.5);
    hOff.feed(aOff.source);
    hOff.finish(aOff.fullBlob(), 'field', b.keep);
    await tick();
    b.calls[0].answer('первая');
    b.calls[1].answer('вторая');
    await tick();
    expect(b.kept.at(-1)).toEqual(['первая вторая', 'field']);
    expect(b.archived).toHaveLength(0);

    // 2. Archive enabled with silent middle chunk skipped: commits full 15 s WAV with dispatched indices [0, 2]
    const aOn = customStream(15.0, (buf, rate) => {
      addTone(buf, rate, 0.2, 4.8, -22, 220);
      addTone(buf, rate, 10.2, 14.8, -22, 260);
    });
    const cStart = b.calls.length;
    const hOn = b.jobs.beginChunked('chat:arch-on', { seconds: 5, pauseSplit: false, target, archive: true }, b.keep);
    aOn.pushUpTo(5.1);
    hOn.feed(aOn.source);
    aOn.pushUpTo(10.1);
    hOn.feed(aOn.source);
    hOn.finish(aOn.fullBlob(), 'send', b.keep);
    await tick();
    expect(b.calls.length - cStart).toBe(2);
    b.calls[cStart].answer('начало');
    b.calls[cStart + 1].answer('конец');
    await tick();
    expect(b.kept.at(-1)).toEqual(['начало конец', 'send']);
    expect(b.archived).toHaveLength(1);
    expect(b.archived[0].target).toBe(target);
    expect(b.archived[0].chunks).toEqual([0, 2]);
    expect(wavSampleCount(await b.archived[0].audio.arrayBuffer())).toBe(15 * 16_000);

    // 3. Cancelled chunked dictation never invokes onArchiveChunked
    const aCancel = speechStream(12);
    const hCancel = b.jobs.beginChunked('chat:arch-cancel', { seconds: 10, pauseSplit: false, target, archive: true }, b.keep);
    aCancel.pushUpTo(10.5);
    hCancel.feed(aCancel.source);
    await tick();
    b.jobs.cancel('chat:arch-cancel');
    await tick();
    expect(b.archived).toHaveLength(1);

    // 4. Auto-fallback does NOT invoke onArchiveChunked (server archives ?fallback=1 directly once)
    const aFb = speechStream(12);
    const fbStart = b.calls.length;
    const hFb = b.jobs.beginChunked('chat:arch-fb', { seconds: 10, pauseSplit: false, target, archive: true }, b.keep);
    aFb.pushUpTo(10.5);
    hFb.feed(aFb.source);
    hFb.finish(aFb.fullBlob(), 'field', b.keep);
    await tick();
    b.calls[fbStart].answer('');
    await tick();
    const fbReq = b.calls.at(-1)!;
    expect(fbReq.chunk?.fallback).toBe(true);
    fbReq.answer('распознано целиком');
    await tick();
    expect(b.kept.at(-1)).toEqual(['распознано целиком', 'field']);
    expect(b.archived).toHaveLength(1);
  });
});
