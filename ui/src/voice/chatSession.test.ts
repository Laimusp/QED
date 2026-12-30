import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AwaySession, RepoInfo, SessionInfo, Task, VoiceStatus } from '@shared/api';
import { encodeWav } from './audio';
import {
  chatVoiceKey,
  checkSourceAvailability,
  compactVoiceProblem,
  createChatVoice,
  voiceSourceTitle,
  type ChatVoiceSource,
} from './chatSession';
import { NOT_HEARD, createVoiceJobs, type VoiceThen } from './jobs';
import type { PcmCaptureSource, Recording, StartRecordingOptions } from './recorder';
import { canAttachChunking } from '../components/chat/Voice';
import type { VoiceDeliverOutcome } from '../chat/voiceSend';
import type { UiState } from '../store';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flush(turns = 6): Promise<void> {
  return (async () => {
    for (let i = 0; i < turns; i++) await Promise.resolve();
  })();
}

function readyStatus(over: Partial<VoiceStatus> = {}): VoiceStatus {
  return {
    key: 'sk-…1234',
    model: null,
    default_model: 'openai/whisper-1',
    proxy: null,
    engine: 'openrouter',
    codex: { login: 'ready', plan: 'plus', email: 'dev@example.com' },
    openai: { url: 'http://127.0.0.1:8080/v1/audio/transcriptions', model: 'whisper-1', has_key: false },
    local: { model: 'a'.repeat(64), device: null, language: null, idle: 15 },
    voice_target: 'target-0123456789abcdef',
    chunking: { enabled: false, seconds: 10, pause_split: true },
    chunk_target: 'chunk-target-0123456789',
    ...over,
  };
}

function makeFakeRecording(opts?: { withPcm?: boolean; initialSecs?: number }) {
  let secs = opts?.initialSecs ?? 0;
  let lvl = 0.5;
  let stopped = false;
  let cancelled = false;
  const pcmListeners = new Set<() => void>();
  let pcmSamples = new Int16Array(0);
  const stopGate = deferred<Blob>();
  let autoStop = true;

  const pcm: PcmCaptureSource | undefined = opts?.withPcm
    ? {
        sampleRate: 16000,
        samples: () => pcmSamples.length,
        readPcm: (s, e) => pcmSamples.subarray(s, e),
        sliceWav: (s, e) => {
          const seg = pcmSamples.subarray(s, e);
          const f = new Float32Array(seg.length);
          for (let i = 0; i < seg.length; i++) f[i] = seg[i] / 32768;
          return encodeWav(f, 16000);
        },
        onData: (fn) => {
          pcmListeners.add(fn);
          return () => pcmListeners.delete(fn);
        },
      }
    : undefined;

  const rec: Recording = {
    level: () => lvl,
    seconds: () => secs,
    ...(pcm ? { pcm } : {}),
    stop: () => {
      stopped = true;
      if (autoStop) {
        const f = new Float32Array(pcmSamples.length || 1600);
        for (let i = 0; i < pcmSamples.length; i++) f[i] = pcmSamples[i] / 32768;
        if (!pcmSamples.length) f.fill(0.2);
        return Promise.resolve(new Blob([encodeWav(f, 16000)], { type: 'audio/wav' }));
      }
      return stopGate.promise;
    },
    cancel: () => {
      cancelled = true;
    },
  };

  return {
    rec,
    setSecs: (s: number) => {
      secs = s;
    },
    setLevel: (v: number) => {
      lvl = v;
    },
    pushSpeechSeconds: (count: number) => {
      const next = new Int16Array(pcmSamples.length + Math.round(count * 16000));
      next.set(pcmSamples, 0);
      for (let i = pcmSamples.length; i < next.length; i++) {
        next[i] = Math.round(Math.sin(i * 0.1) * 12000);
      }
      pcmSamples = next;
      for (const fn of [...pcmListeners]) fn();
    },
    deferStop: () => {
      autoStop = false;
      return stopGate;
    },
    isStopped: () => stopped,
    isCancelled: () => cancelled,
  };
}

function makeHarness(opts?: {
  status?: VoiceStatus | null;
  transcribe?: (audio: Blob, signal: AbortSignal, id: string, chunk?: unknown) => Promise<{ text: string }>;
  deliverAway?: (source: ChatVoiceSource, words: string, then: VoiceThen) => Promise<VoiceDeliverOutcome>;
  startRecording?: (options?: StartRecordingOptions) => Promise<Recording>;
}) {
  let seq = 0;
  let now = 1000;
  let status: VoiceStatus | null = opts?.status !== undefined ? opts.status : readyStatus();
  const transcribeCalls: Array<{ id: string; chunk: unknown }> = [];
  const transcribeMock =
    opts?.transcribe ??
    (async (_audio, _signal, id, chunk) => {
      transcribeCalls.push({ id, chunk });
      return { text: 'распознанный текст' };
    });

  const jobs = createVoiceJobs({
    transcribe: (audio, signal, id, chunk) => {
      if (opts?.transcribe) transcribeCalls.push({ id, chunk });
      return transcribeMock(audio, signal, id, chunk);
    },
    toWav: async (b) => b,
    hidden: () => false,
    onVisibility: () => {},
    wait: async () => {},
    newId: () => `rec-${++seq}`,
    now: () => now,
  });

  const onStopCalls: Array<{ sid: string; then: VoiceThen; ask: unknown }> = [];
  const deliverCalls: Array<{ source: ChatVoiceSource; words: string; then: VoiceThen }> = [];
  const toasts: Array<{ level: string; message: string }> = [];
  const startCalls: StartRecordingOptions[] = [];
  const defaultRec = makeFakeRecording();

  const deliverMock =
    opts?.deliverAway ??
    (async (source, words, then) => {
      deliverCalls.push({ source, words, then });
      return then === 'send' ? 'sent' : 'draft';
    });

  const ctrl = createChatVoice({
    jobs,
    startRecording: async (o) => {
      startCalls.push(o ?? {});
      if (opts?.startRecording) return opts.startRecording(o);
      return defaultRec.rec;
    },
    getVoiceStatus: () => status,
    voiceReady: (v) => Boolean(v.key || v.engine === 'local'),
    notReadyWords: () => 'Голосовой ввод не настроен',
    voiceStatus: async () => status,
    freshVoiceStatus: async () => status,
    fetchFreshVoiceStatus: async () => status,
    warmVoice: () => {},
    canAttachChunking,
    onStop: (sid, then, ask) => onStopCalls.push({ sid, then, ask }),
    deliverAway: async (source, words, then) => {
      if (opts?.deliverAway) deliverCalls.push({ source, words, then });
      return deliverMock(source, words, then);
    },
    toast: (level, message) => toasts.push({ level, message }),
    now: () => now,
  });

  return {
    ctrl,
    jobs,
    defaultRec,
    transcribeCalls,
    onStopCalls,
    deliverCalls,
    toasts,
    startCalls,
    setNow: (v: number) => {
      now = v;
    },
    setStatus: (v: VoiceStatus | null) => {
      status = v;
    },
  };
}

const sourceA: ChatVoiceSource = {
  sessionId: 'sess-a',
  repoRoot: '/proj/alpha',
  parentSessionId: null,
  label: 'Чат «Альфа»',
  startAsk: null,
};

const sourceB: ChatVoiceSource = {
  sessionId: 'sess-b',
  repoRoot: '/proj/beta',
  parentSessionId: null,
  label: 'T-042 · Новая кнопка',
  startAsk: null,
};

afterEach(() => {
  vi.useRealTimers();
});

describe('createChatVoice — cross-chat continuous dictation (T-422)', () => {
  it('keeps one microphone bound to the source across switches and refuses a second mic', async () => {
    vi.useFakeTimers();
    const openGate = deferred<Recording>();
    const fakeRec = makeFakeRecording();
    const h = makeHarness({ startRecording: () => openGate.promise });

    // Start recording in chat A while permission prompt is still pending
    expect(h.ctrl.start(sourceA)).toBe(true);
    expect(h.ctrl.getSnapshot().phase).toBe('starting');
    expect(h.ctrl.getSnapshot().source?.sessionId).toBe('sess-a');
    expect(h.ctrl.getSnapshot().showStartingLabel).toBe(false);

    // Delayed «Включаю…» label after 150 ms
    vi.advanceTimersByTime(160);
    expect(h.ctrl.getSnapshot().showStartingLabel).toBe(true);

    // Attempt to start a second microphone from chat B while A is still starting → refused
    expect(h.ctrl.start(sourceB)).toBe(false);
    expect(h.startCalls).toHaveLength(1);

    // Permission resolves after switching to chat B — bound to source A
    openGate.resolve(fakeRec.rec);
    await flush();
    expect(h.ctrl.getSnapshot().phase).toBe('recording');
    expect(h.ctrl.getSnapshot().source?.sessionId).toBe('sess-a');
    expect(h.ctrl.blocksReload()).toBe(true);

    // Still refuses a second mic while recording
    expect(h.ctrl.start(sourceB)).toBe(false);
    expect(h.startCalls).toHaveLength(1);

    // Continuous wave and timer advance while switching views
    fakeRec.setLevel(0.8);
    h.ctrl.stepLiveWave(1000, 32);
    h.ctrl.stepLiveWave(1080, 32);
    h.ctrl.stepLiveWave(1160, 32);
    expect(h.ctrl.getSnapshot().wave.bars.length).toBeGreaterThanOrEqual(2);

    fakeRec.setSecs(3.4);
    vi.advanceTimersByTime(250);
    expect(h.ctrl.getSnapshot().secs).toBe(3);

    h.ctrl.cancel();
    expect(fakeRec.isCancelled()).toBe(true);
    expect(h.ctrl.getSnapshot().phase).toBe('idle');
    expect(h.ctrl.blocksReload()).toBe(false);
  });

  it('tracks real status transitions on stop-to-draft and stop-to-send while away (no premature success)', async () => {
    const trGate = deferred<{ text: string }>();
    const sendGate = deferred<VoiceDeliverOutcome>();
    const h = makeHarness({
      transcribe: () => trGate.promise,
      deliverAway: () => sendGate.promise,
    });

    h.ctrl.start(sourceA);
    await flush();
    expect(h.ctrl.getSnapshot().phase).toBe('recording');

    // Stop with ↑ from chat B (away: source A composer is not attached to jobs)
    h.ctrl.stop('send');
    // Double-stop protection: second stop is a no-op
    h.ctrl.stop('send');
    expect(h.onStopCalls).toHaveLength(1);
    expect(h.onStopCalls[0]).toEqual({ sid: 'sess-a', then: 'send', ask: null });

    // Immediately shows busy «Распознаю…», NOT premature success
    expect(h.ctrl.getSnapshot().phase).toBe('idle');
    expect(h.ctrl.getSnapshot().notice).toMatchObject({
      tone: 'busy',
      text: 'Распознаю…',
      source: { sessionId: 'sess-a' },
    });

    // Transcription finishes → transitions to «Отправляю…» while async delivery runs
    trGate.resolve({ text: 'привет альфа' });
    await flush();
    expect(h.deliverCalls).toHaveLength(1);
    expect(h.deliverCalls[0].source.sessionId).toBe('sess-a');
    expect(h.deliverCalls[0].words).toBe('привет альфа');
    expect(h.ctrl.getSnapshot().notice).toMatchObject({
      tone: 'busy',
      text: 'Отправляю…',
    });

    // Async delivery resolves as sent → now shows green ok «Отправлено»
    sendGate.resolve('sent');
    await flush();
    expect(h.ctrl.getSnapshot().notice).toMatchObject({
      tone: 'ok',
      text: 'Отправлено',
      source: { sessionId: 'sess-a' },
    });

    // Visiting source chat A clears the completed notice
    h.ctrl.markSessionViewed('sess-a');
    expect(h.ctrl.getSnapshot().notice).toBeNull();
  });

  it('shows truthful warn/err notice when away send falls back to draft or fails, or transcription fails/empty', async () => {
    // 1) Fallback to draft (e.g. question appeared while away)
    {
      const h = makeHarness({ deliverAway: async () => 'fallback_draft' });
      h.ctrl.start(sourceA);
      await flush();
      h.ctrl.stop('send');
      await flush();
      expect(h.ctrl.getSnapshot().notice).toMatchObject({ tone: 'warn', text: 'Сохранено в черновике' });
    }

    // 2) Send error
    {
      const h = makeHarness({ deliverAway: async () => 'error' });
      h.ctrl.start(sourceA);
      await flush();
      h.ctrl.stop('send');
      await flush();
      expect(h.ctrl.getSnapshot().notice).toMatchObject({ tone: 'err', text: 'Не удалось отправить' });
    }

    // 3) Empty transcription (NOT_HEARD)
    {
      const h = makeHarness({ transcribe: async () => ({ text: '   ' }) });
      h.ctrl.start(sourceA);
      await flush();
      h.ctrl.stop('field');
      await flush();
      expect(h.jobs.slot(chatVoiceKey('sess-a')).problem?.text).toBe(NOT_HEARD);
      expect(h.ctrl.getSnapshot().notice).toMatchObject({ tone: 'warn', text: 'Слов не расслышал' });
    }

    // 4) Transcription HTTP failure
    {
      const h = makeHarness({
        transcribe: async () => {
          throw Object.assign(new Error('Сервер распознавания недоступен'), { status: 503 });
        },
      });
      h.ctrl.start(sourceA);
      await flush();
      h.ctrl.stop('field');
      await flush();
      expect(h.jobs.slot(chatVoiceKey('sess-a')).problem?.retry).toBe(true);
      expect(h.ctrl.getSnapshot().notice).toMatchObject({
        tone: 'err',
        text: 'Ошибка распознавания',
        detail: 'Сервер распознавания недоступен',
      });
    }

    // 5) Permission denied while user already switched away
    {
      const h = makeHarness({
        startRecording: async () => {
          throw new Error('Браузер не дал микрофон → разреши его этой странице');
        },
      });
      h.ctrl.start(sourceA);
      await flush();
      expect(h.ctrl.getSnapshot().phase).toBe('idle');
      expect(h.ctrl.getSnapshot().notice).toMatchObject({
        tone: 'err',
        text: 'Нет доступа к микрофону',
      });
    }
  });

  it('delivers directly into mounted source field without leaving an away notice', async () => {
    const received: Array<{ words: string; then: VoiceThen }> = [];
    const h = makeHarness();
    const detach = h.jobs.attach(chatVoiceKey('sess-a'), (words, then) => {
      received.push({ words, then });
    });
    h.ctrl.start(sourceA);
    await flush();
    h.ctrl.stop('field');
    await flush();
    expect(received).toEqual([{ words: 'распознанный текст', then: 'field' }]);
    expect(h.deliverCalls).toHaveLength(0);
    expect(h.ctrl.getSnapshot().notice).toBeNull();
    detach();
  });

  it('preserves chunked dictation across switches and delivers assembled text to source draft', async () => {
    const fakeRec = makeFakeRecording({ withPcm: true });
    let chunkNo = 0;
    const h = makeHarness({
      status: readyStatus({
        engine: 'local',
        chunking: { enabled: true, seconds: 5, pause_split: false },
      }),
      startRecording: async () => fakeRec.rec,
      transcribe: async () => ({ text: `часть-${++chunkNo}` }),
    });

    h.ctrl.start(sourceA);
    await flush();
    expect(h.ctrl.getSnapshot().phase).toBe('recording');
    expect(h.ctrl.getSnapshot().chunked).toMatchObject({ sent: 0, local: true });

    // Stream 6 seconds of speech while away in chat B → first 5 s chunk dispatches automatically
    fakeRec.pushSpeechSeconds(6);
    await flush();
    expect(h.transcribeCalls.length).toBeGreaterThanOrEqual(1);
    expect(h.ctrl.getSnapshot().chunked?.sent).toBeGreaterThanOrEqual(1);

    // Stop to draft while still away → final tail transcribed and full assembled text delivered to source A
    h.ctrl.stop('field');
    await flush(12);
    expect(h.deliverCalls).toHaveLength(1);
    expect(h.deliverCalls[0].source.sessionId).toBe('sess-a');
    expect(h.deliverCalls[0].words).toBe('часть-1 часть-2');
    expect(h.ctrl.getSnapshot().notice).toMatchObject({ tone: 'ok', text: 'Текст в черновике' });
  });

  it('handles unexpected microphone disconnect (device loss) cleanly with and without captured audio', async () => {
    // With recorded audio → saves to draft + warns
    {
      const fakeRec = makeFakeRecording({ initialSecs: 2.0 });
      const h = makeHarness({ startRecording: async () => fakeRec.rec });
      h.ctrl.start(sourceA);
      await flush();
      h.startCalls[0].onEnded?.();
      await flush();
      expect(fakeRec.isStopped()).toBe(true);
      expect(h.toasts.some((t) => t.level === 'warn' && /отключился/i.test(t.message))).toBe(true);
      expect(h.deliverCalls).toHaveLength(1);
      expect(h.ctrl.getSnapshot().notice).toMatchObject({ tone: 'ok', text: 'Текст в черновике' });
    }

    // Without captured audio → cancels and reports mic lost
    {
      const fakeRec = makeFakeRecording({ initialSecs: 0 });
      const h = makeHarness({ startRecording: async () => fakeRec.rec });
      h.ctrl.start(sourceA);
      await flush();
      h.startCalls[0].onEnded?.();
      await flush();
      expect(fakeRec.isCancelled()).toBe(true);
      expect(h.deliverCalls).toHaveLength(0);
      expect(h.ctrl.getSnapshot().phase).toBe('idle');
      expect(h.ctrl.getSnapshot().notice).toMatchObject({ tone: 'err', text: 'Микрофон отключился' });
    }
  });

  it('syncStore keeps recording across project switches and stops/cancels when source ends, needs input or closes', async () => {
    const baseState = (over: Partial<UiState> = {}): Pick<UiState, 'loaded' | 'repo' | 'serverStopped' | 'sessions' | 'away' | 'childSessions' | 'projectDocks'> => ({
      loaded: true,
      repo: { root: '/proj/alpha', name: 'alpha', branch: 'main', config: {} as RepoInfo['config'] },
      serverStopped: false,
      sessions: [{ session_id: 'sess-a', task: null, state: 'waiting', started: '2026-12-30T10:00:00Z', updated: '2026-12-30T10:00:00Z', cols: 120, rows: 30, cwd: '/proj/alpha', worktree: false, chat: true }],
      away: [],
      childSessions: new Map(),
      projectDocks: new Map(),
      ...over,
    });

    // Live session moved to `away` on project switch → ok
    const awayA: AwaySession = {
      session_id: 'sess-a',
      task: null,
      title: '',
      state: 'waiting',
      started: '2026-12-30T10:00:00Z',
      updated: '2026-12-30T10:00:00Z',
      cols: 120,
      rows: 30,
      cwd: '/proj/alpha',
      worktree: false,
      chat: true,
      repo: '/proj/alpha',
      repo_name: 'alpha',
    };
    expect(
      checkSourceAvailability(
        baseState({ repo: { root: '/proj/beta', name: 'beta', branch: 'main', config: {} as RepoInfo['config'] }, sessions: [], away: [awayA] }),
        sourceA,
      ),
    ).toBe('ok');

    // Source enters `needs_input` → stop_to_draft
    const h = makeHarness();
    h.ctrl.start(sourceA);
    await flush();
    h.ctrl.syncStore(
      baseState({
        sessions: [{ session_id: 'sess-a', task: null, state: 'needs_input', started: '', updated: '', cols: 120, rows: 30, cwd: '/proj/alpha', worktree: false, chat: true }],
      }),
    );
    await flush();
    expect(h.defaultRec.isStopped()).toBe(true);
    expect(h.ctrl.getSnapshot().phase).toBe('idle');

    // Source removed / closed → cancel immediately without sending
    const fakeRec2 = makeFakeRecording();
    const h2 = makeHarness({ startRecording: async () => fakeRec2.rec });
    h2.ctrl.start(sourceA);
    await flush();
    h2.ctrl.onSessionClosed('sess-a');
    expect(fakeRec2.isCancelled()).toBe(true);
    expect(h2.ctrl.getSnapshot().phase).toBe('idle');
    expect(h2.ctrl.getSnapshot().notice).toBeNull();
  });

  it('yieldToOtherMic stops active chat recording to draft so non-chat mic never opens a second stream', async () => {
    const h = makeHarness();
    h.ctrl.start(sourceA);
    await flush();
    h.ctrl.yieldToOtherMic();
    await flush();
    expect(h.defaultRec.isStopped()).toBe(true);
    expect(h.ctrl.getSnapshot().phase).toBe('idle');
    expect(h.deliverCalls).toHaveLength(1);
  });

  it('formats voiceSourceTitle for tasks, chats, away sessions and subagents', () => {
    const sessTask: SessionInfo = {
      session_id: 's1',
      task: 'T-042',
      state: 'running',
      started: '2026-12-30T10:00:00Z',
      updated: '2026-12-30T10:00:00Z',
      cols: 120,
      rows: 30,
      cwd: '/proj/alpha',
      worktree: false,
    };
    const sessChat: SessionInfo = {
      session_id: 's2',
      task: null,
      chat: true,
      chat_title: 'Идея дизайна',
      state: 'waiting',
      started: '2026-12-30T10:00:00Z',
      updated: '2026-12-30T10:00:00Z',
      cols: 120,
      rows: 30,
      cwd: '/proj/alpha',
      worktree: false,
    };
    const sessSub: SessionInfo = {
      session_id: 's3',
      parent_session: 's1',
      subagent_desc: 'Поиск тестов',
      task: null,
      state: 'running',
      started: '2026-12-30T10:00:00Z',
      updated: '2026-12-30T10:00:00Z',
      cols: 120,
      rows: 30,
      cwd: '/proj/alpha',
      worktree: false,
    };
    const state = {
      sessions: [sessTask, sessChat],
      childSessions: new Map([['s3', sessSub]]),
      away: [
        {
          session_id: 's4',
          task: 'T-007',
          title: 'Починить сборку',
          state: 'waiting' as const,
          started: '2026-12-30T10:00:00Z',
          updated: '2026-12-30T10:00:00Z',
          cols: 120,
          rows: 30,
          cwd: '/proj/other',
          worktree: false,
          repo: '/proj/other',
          repo_name: 'other',
        },
      ],
      tasks: [{ id: 'T-042', title: 'Плавная диктовка' } as Task],
    };

    expect(voiceSourceTitle(state, { ...sourceA, sessionId: 's1' })).toBe('T-042 · Плавная диктовка');
    expect(voiceSourceTitle(state, { ...sourceA, sessionId: 's2' })).toBe('Чат «Идея дизайна»');
    expect(voiceSourceTitle(state, { ...sourceA, sessionId: 's3', parentSessionId: 's1' })).toBe('Субагент «Поиск тестов»');
    expect(voiceSourceTitle(state, { ...sourceA, sessionId: 's4' })).toBe('T-007 · Починить сборку');
    expect(voiceSourceTitle(state, { ...sourceA, sessionId: 'missing', label: 'Чат «Запасной»' })).toBe('Чат «Запасной»');

    expect(compactVoiceProblem({ text: NOT_HEARD, retry: false, settings: false })).toEqual({ tone: 'warn', text: 'Слов не расслышал' });
    expect(compactVoiceProblem({ text: 'Нет ключа', retry: false, settings: true })).toEqual({ tone: 'err', text: 'Нужна настройка голоса' });
  });
});
