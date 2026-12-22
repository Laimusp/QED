import { describe, expect, it } from 'vitest';
import { NOT_HEARD, REASK_MAX, createVoiceJobs, type VoiceThen } from './jobs';

/** A request the test answers by hand. */
interface Call {
  id: string;
  audio: Blob;
  signal: AbortSignal;
  answer(text: string): void;
  refuse(status: number, message: string): void;
}

function bench() {
  const calls: Call[] = [];
  const page = { hidden: false, onVisibility: null as (() => void) | null };
  const waits: number[] = [];
  let n = 0;
  const jobs = createVoiceJobs({
    transcribe: (audio, signal, id) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        calls.push({
          id,
          audio,
          signal,
          answer: (text) => resolve({ text }),
          refuse: (status, message) => reject(Object.assign(new Error(message), { status })),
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
