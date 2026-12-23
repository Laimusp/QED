import { describe, expect, it } from 'vitest';
import { createPcmStream, wavSampleCount } from './audio';
import { EMPTY_CHUNK_WORDS, NOT_HEARD, REASK_MAX, createVoiceJobs, type VoiceThen } from './jobs';

/** A request the test answers by hand. */
interface Call {
  id: string;
  audio: Blob;
  signal: AbortSignal;
  chunk?: { target: string };
  answer(text: string): void;
  refuse(status: number, message: string, body?: unknown): void;
}

function bench() {
  const calls: Call[] = [];
  const page = { hidden: false, onVisibility: null as (() => void) | null };
  const waits: number[] = [];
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
    toWav: async (b) => new Blob([await b.arrayBuffer()], { type: 'audio/wav' }),
    hidden: () => page.hidden,
    onVisibility: (fn) => {
      page.onVisibility = fn;
    },
    wait: async (ms) => {
      waits.push(ms);
    },
    newId: () => `rec-${String(++n).padStart(8, '0')}`,
  });
  const got: Array<[string, VoiceThen]> = [];
  const field = (w: string, then: VoiceThen) => void got.push([w, then]);
  const kept: Array<[string, VoiceThen]> = [];
  const keep = (w: string, then: VoiceThen) => void kept.push([w, then]);
  const setHidden = (hidden: boolean) => {
    page.hidden = hidden;
    page.onVisibility?.();
  };
  return { jobs, calls, waits, got, field, kept, keep, setHidden };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const wav = () => new Blob(['RIFF'], { type: 'audio/wav' });
const broken = (c: Call) => c.refuse(0, 'сервер недоступен (Failed to fetch)');

describe('the recognitions of the voice input by field (T-166)', () => {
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

function speechStream(durationSec: number, dbFs = -22) {
  const rate = 16000;
  const stream = createPcmStream({ inputRate: rate, targetRate: rate });
  const buf = new Float32Array(Math.round(durationSec * rate));
  const amp = 10 ** (dbFs / 20) * Math.SQRT2;
  for (let i = 0; i < buf.length; i++) buf[i] = amp * Math.sin((2 * Math.PI * 220 * i) / rate);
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

  it('does not emit partial text on empty first chunk when recording continues, keeping retryWhole', async () => {
    const b = bench();
    const audio = speechStream(12);
    const h = b.jobs.beginChunked('chat:s1', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);

    // Chunk 0 fails with empty reply while recording is still ongoing (no chunk 1 cut yet)
    audio.pushUpTo(5.2);
    h.feed(audio.source);
    await tick();
    b.calls[0].answer('   ');
    await tick();

    // User keeps speaking to 12 s and stops
    audio.pushUpTo(12);
    h.finish(audio.fullBlob(), 'field', b.keep);
    await tick();
    expect(b.kept).toEqual([]);
    expect(b.jobs.slot('chat:s1').problem).toEqual({
      text: EMPTY_CHUNK_WORDS,
      retry: false,
      retryWhole: true,
      settings: false,
    });

    // Explicit whole-recording retry sends full 12 s under a brand new id without chunk flag
    b.jobs.retryWhole('chat:s1', b.keep);
    await tick();
    expect(b.calls).toHaveLength(2);
    expect(b.calls[1].chunk).toBeUndefined();
    expect(b.calls[1].id).not.toBe(b.calls[0].id);
    expect(wavSampleCount(await b.calls[1].audio.arrayBuffer())).toBe(12 * 16_000);
    b.calls[1].answer('полный текст');
    await tick();
    expect(b.kept).toEqual([['полный текст', 'field']]);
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

  it('keeps retryWhole on a single full empty speech chunk and updates stoppedEarly immediately', async () => {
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
    expect(b.jobs.slot('chat:s1').problem).toMatchObject({ text: EMPTY_CHUNK_WORDS, retry: false, retryWhole: true });

    // Single full chunk returning empty speech still preserves retryWhole
    const audio2 = speechStream(3);
    const h2 = b.jobs.beginChunked('chat:s2', { seconds: 5, pauseSplit: false, target: chunkTarget }, b.keep);
    h2.finish(audio2.fullBlob(), 'field', b.keep);
    await tick();
    b.calls[1].answer('');
    await tick();
    expect(b.jobs.slot('chat:s2').problem).toMatchObject({ text: EMPTY_CHUNK_WORDS, retry: false, retryWhole: true });
    b.jobs.retryWhole('chat:s2', b.keep);
    await tick();
    expect(b.calls).toHaveLength(3);
    expect(b.calls[2].chunk).toBeUndefined();
    b.calls[2].answer('распознано');
    await tick();
    expect(b.kept).toEqual([['распознано', 'field']]);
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
});
