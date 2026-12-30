import { afterEach, describe, expect, it, vi } from 'vitest';
import { VOICE_AUDIO_BYTES_MAX } from '@shared/api';
import { WAV_HEADER_BYTES, levelOf } from './audio';
import {
  MicError,
  PCM_WORKLET_NAME,
  PCM_WORKLET_SOURCE,
  audioConstraints,
  isAndroid,
  isMacSafari,
  needsMacSafariEchoWorkaround,
  pickAndroidBuiltInMic,
  resetSharedAudioContext,
  safariMajorVersion,
  startRecording,
  toWav,
  type AudioDeviceLike,
} from './recorder';

interface FakeTrack {
  stopped: boolean;
  readyState?: string;
  listeners: Map<string, Set<() => void>>;
  addEventListener: (type: string, fn: () => void) => void;
  removeEventListener: (type: string, fn: () => void) => void;
  fireEnded: () => void;
  stop: () => void;
}

function makeStream() {
  const listeners = new Map<string, Set<() => void>>();
  const track: FakeTrack = {
    stopped: false,
    readyState: 'live',
    listeners,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    fireEnded() {
      this.readyState = 'ended';
      for (const fn of [...(listeners.get('ended') ?? [])]) fn();
    },
    stop() {
      this.stopped = true;
      this.readyState = 'ended';
    },
  };
  return {
    track,
    stream: { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream,
  };
}

interface FakePort {
  onmessage: ((ev: MessageEvent) => void) | null;
  posted: unknown[];
  postMessage: (msg: unknown) => void;
  emit: (data: unknown) => void;
}

function makePort(autoFlush = true): FakePort {
  const port: FakePort = {
    onmessage: null,
    posted: [],
    postMessage(msg: unknown) {
      port.posted.push(msg);
      if (autoFlush && (msg as { type?: string } | null)?.type === 'flush') {
        queueMicrotask(() => port.emit({ type: 'flushed' }));
      }
    },
    emit(data: unknown) {
      port.onmessage?.({ data } as MessageEvent);
    },
  };
  return port;
}

interface EnvOptions {
  sampleRate?: number;
  initialState?: AudioContextState;
  resumeGate?: (ctxIndex: number, call: number) => Promise<void>;
  onResume?: (ctxIndex: number, call: number) => Promise<void> | void;
  onSuspend?: (ctxIndex: number, call: number) => Promise<void> | void;
  onCreateSource?: (ctxIndex: number) => void;
  onCreateWorkletNode?: (ctxIndex: number) => void;
  getUserMedia?: (c: MediaStreamConstraints) => Promise<MediaStream>;
  enumerateDevices?: () => Promise<AudioDeviceLike[]>;
  workletModule?: 'ok' | 'fail' | 'missing';
  autoFlush?: boolean;
  mediaRecorder?: boolean;
  userAgent?: string;
  maxTouchPoints?: number;
}

interface FakeCtxRecord {
  index: number;
  ctx: {
    readonly state: AudioContextState;
    sampleRate: number;
    destination: { kind: string; ctxIndex: number };
    audioWorklet?: { addModule: ReturnType<typeof vi.fn> };
    resume: ReturnType<typeof vi.fn>;
    suspend: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    createMediaStreamSource: ReturnType<typeof vi.fn>;
    createGain: ReturnType<typeof vi.fn>;
    createAnalyser: ReturnType<typeof vi.fn>;
  };
  readonly state: AudioContextState;
  readonly closed: boolean;
  readonly resumeCalls: number;
  readonly suspendCalls: number;
  readonly addModuleCalls: number;
  setState: (s: AudioContextState) => void;
}

function installEnv(opts: EnvOptions = {}) {
  const constraintsSeen: MediaStreamConstraints[] = [];
  const streams: Array<ReturnType<typeof makeStream>> = [];
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const nodes: Array<{ port: FakePort; disconnected: boolean; connectedTo: unknown[]; ctxIndex: number }> = [];
  const sinks: Array<{ gain: { value: number }; disconnected: boolean; connectedTo: unknown[]; ctxIndex: number }> = [];
  const sources: Array<{ disconnected: boolean; connectedTo: unknown[]; ctxIndex: number }> = [];
  const analysers: Array<{ fftSize: number; frame: Float32Array; disconnected: boolean; ctxIndex: number }> = [];
  const contexts: FakeCtxRecord[] = [];
  const mediaRecorders: Array<{
    state: string;
    mimeType: string;
    started: boolean;
    stopped: boolean;
    startCalls: number[];
    ondataavailable: ((e: { data: Blob }) => void) | null;
    onstop: (() => void) | null;
    onerror: (() => void) | null;
    start: (ms?: number) => void;
    stop: () => void;
    emitChunk: (data: Blob) => void;
  }> = [];

  const makeCtxRecord = (index: number): FakeCtxRecord => {
    let ctxState: AudioContextState = opts.initialState ?? 'suspended';
    let ctxClosed = false;
    let resumeCalls = 0;
    let suspendCalls = 0;
    let addModuleCalls = 0;
    const destination = { kind: 'destination', ctxIndex: index };

    const ctx = {
      get state() {
        return ctxState;
      },
      sampleRate: opts.sampleRate ?? 48000,
      destination,
      audioWorklet:
        opts.workletModule === 'missing'
          ? undefined
          : {
              addModule: vi.fn(async () => {
                addModuleCalls++;
                if (opts.workletModule === 'fail') throw new Error('worklet load failed');
              }),
            },
      resume: vi.fn(async () => {
        resumeCalls++;
        if (opts.onResume) await opts.onResume(index, resumeCalls);
        if (opts.resumeGate) await opts.resumeGate(index, resumeCalls);
        if (!ctxClosed) ctxState = 'running';
      }),
      suspend: vi.fn(async () => {
        suspendCalls++;
        if (opts.onSuspend) await opts.onSuspend(index, suspendCalls);
        if (!ctxClosed) ctxState = 'suspended';
      }),
      close: vi.fn(async () => {
        ctxClosed = true;
        ctxState = 'closed';
      }),
      createMediaStreamSource: vi.fn(() => {
        opts.onCreateSource?.(index);
        const s = {
          ctxIndex: index,
          disconnected: false,
          connectedTo: [] as unknown[],
          connect(target: unknown) {
            this.connectedTo.push(target);
          },
          disconnect() {
            this.disconnected = true;
          },
        };
        sources.push(s);
        return s;
      }),
      createGain: vi.fn(() => {
        const g = {
          ctxIndex: index,
          gain: { value: 1 },
          disconnected: false,
          connectedTo: [] as unknown[],
          connect(target: unknown) {
            this.connectedTo.push(target);
          },
          disconnect() {
            this.disconnected = true;
          },
        };
        sinks.push(g);
        return g;
      }),
      createAnalyser: vi.fn(() => {
        const a = {
          ctxIndex: index,
          fftSize: 1024,
          frame: new Float32Array(1024),
          disconnected: false,
          connect: vi.fn(),
          disconnect() {
            this.disconnected = true;
          },
          getFloatTimeDomainData(out: Float32Array) {
            out.set(a.frame.subarray(0, out.length));
          },
        };
        analysers.push(a);
        return a;
      }),
    };

    const rec: FakeCtxRecord = {
      index,
      ctx,
      get state() {
        return ctxState;
      },
      get closed() {
        return ctxClosed;
      },
      get resumeCalls() {
        return resumeCalls;
      },
      get suspendCalls() {
        return suspendCalls;
      },
      get addModuleCalls() {
        return addModuleCalls;
      },
      setState(s: AudioContextState) {
        ctxState = s;
        if (s === 'closed') ctxClosed = true;
      },
    };
    contexts.push(rec);
    return rec;
  };

  class FakeAudioContext {
    constructor() {
      const rec = makeCtxRecord(contexts.length);
      return rec.ctx as unknown as FakeAudioContext;
    }
  }

  class FakeAudioWorkletNode {
    port: FakePort;
    disconnected = false;
    connectedTo: unknown[] = [];
    ctxIndex: number;
    constructor(ctxArg: { destination?: { ctxIndex?: number } }, name: string) {
      this.ctxIndex = ctxArg?.destination?.ctxIndex ?? 0;
      if (name !== PCM_WORKLET_NAME) throw new Error(`unknown worklet: ${name}`);
      opts.onCreateWorkletNode?.(this.ctxIndex);
      this.port = makePort(opts.autoFlush ?? true);
      nodes.push(this);
    }
    connect(target: unknown) {
      this.connectedTo.push(target);
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  class FakeMediaRecorder {
    static isTypeSupported = (t: string) => t === 'audio/webm;codecs=opus';
    state = 'inactive';
    mimeType: string;
    started = false;
    stopped = false;
    startCalls: number[] = [];
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(_stream: MediaStream, init?: { mimeType?: string }) {
      this.mimeType = init?.mimeType ?? 'audio/webm';
      mediaRecorders.push(this);
    }
    start(timeslice?: number) {
      this.state = 'recording';
      this.started = true;
      this.startCalls.push(timeslice ?? 0);
    }
    stop() {
      if (this.state === 'inactive') return;
      this.state = 'inactive';
      this.stopped = true;
      this.onstop?.();
    }
    emitChunk(data: Blob) {
      this.ondataavailable?.({ data });
    }
  }

  vi.stubGlobal('isSecureContext', true);
  const enumerateDevices = opts.enumerateDevices ? vi.fn(opts.enumerateDevices) : undefined;
  vi.stubGlobal('navigator', {
    userAgent: opts.userAgent ?? '',
    maxTouchPoints: opts.maxTouchPoints ?? 0,
    mediaDevices: {
      getUserMedia: vi.fn(async (c: MediaStreamConstraints) => {
        constraintsSeen.push(c);
        if (opts.getUserMedia) return opts.getUserMedia(c);
        const s = makeStream();
        streams.push(s);
        return s.stream;
      }),
      ...(enumerateDevices ? { enumerateDevices } : {}),
    },
  });
  vi.stubGlobal('AudioContext', FakeAudioContext);
  if (opts.workletModule === 'missing') {
    vi.stubGlobal('AudioWorkletNode', undefined);
  } else {
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
  }
  if (opts.mediaRecorder === false) {
    vi.stubGlobal('MediaRecorder', undefined);
  } else {
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  }
  const origUrl = globalThis.URL;
  vi.stubGlobal(
    'URL',
    Object.assign(origUrl, {
      createObjectURL: vi.fn(() => {
        const u = `blob:test-${createdUrls.length + 1}`;
        createdUrls.push(u);
        return u;
      }),
      revokeObjectURL: vi.fn((u: string) => {
        revokedUrls.push(u);
      }),
    }),
  );

  return {
    get ctx() {
      return contexts[contexts.length - 1]?.ctx;
    },
    contexts,
    constraintsSeen,
    enumerateDevices,
    streams,
    createdUrls,
    revokedUrls,
    nodes,
    sinks,
    sources,
    analysers,
    mediaRecorders,
    get ctxClosed() {
      return contexts.length > 0 && contexts[contexts.length - 1].closed;
    },
    get ctxSuspended() {
      return contexts.length > 0 && contexts[contexts.length - 1].state === 'suspended';
    },
    get resumeCalls() {
      return contexts.reduce((acc, c) => acc + c.resumeCalls, 0);
    },
    get suspendCalls() {
      return contexts.reduce((acc, c) => acc + c.suspendCalls, 0);
    },
    get addModuleCalls() {
      return contexts.reduce((acc, c) => acc + c.addModuleCalls, 0);
    },
    setCtxState(s: AudioContextState) {
      contexts[contexts.length - 1]?.setState(s);
    },
  };
}

function readWavHeader(buf: ArrayBuffer) {
  const v = new DataView(buf);
  const tag = (at: number, n: number) => String.fromCharCode(...new Uint8Array(buf, at, n));
  const dataBytes = v.getUint32(40, true);
  const samples = new Int16Array(dataBytes / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = v.getInt16(WAV_HEADER_BYTES + i * 2, true);
  return {
    riff: tag(0, 4),
    wave: tag(8, 4),
    channels: v.getUint16(22, true),
    sampleRate: v.getUint32(24, true),
    bitsPerSample: v.getUint16(34, true),
    dataBytes,
    samples,
  };
}

const flushMicrotasks = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

afterEach(() => {
  resetSharedAudioContext();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('voice recorder (T-315)', () => {
  it('disables echoCancellation, noiseSuppression and autoGainControl, awaits ctx.resume(), and encodes 16 kHz mono WAV via AudioWorklet', async () => {
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((r) => (releaseResume = r));
    const env = installEnv({ sampleRate: 48000, initialState: 'suspended', resumeGate: () => resumeGate });

    let resolved = false;
    const recPromise = startRecording({ signalTimeoutMs: 1800 }).then((r) => {
      resolved = true;
      return r;
    });
    await flushMicrotasks();

    // Constraints disable CoreAudio VoiceProcessingIO processing.
    expect(env.constraintsSeen).toEqual([
      {
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
        },
      },
    ]);
    // Still waiting on ctx.resume(): worklet node must not be wired yet.
    expect(env.resumeCalls).toBe(1);
    expect(env.nodes).toHaveLength(0);
    expect(resolved).toBe(false);

    releaseResume();
    await flushMicrotasks();

    expect(env.createdUrls).toHaveLength(1);
    expect(env.revokedUrls).toEqual(env.createdUrls);
    expect(env.nodes).toHaveLength(1);
    // Zero-gain sink keeps Safari/WebKit pulling the worklet graph without speaker output.
    expect(env.sinks).toHaveLength(1);
    expect(env.sinks[0].gain.value).toBe(0);
    expect(env.sinks[0].connectedTo).toEqual([env.ctx.destination]);
    // Still waiting for the first non-zero sample.
    expect(resolved).toBe(false);

    // Emit first live chunk (48 kHz, 300 samples of 0.5 → 100 samples at 16 kHz).
    env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.5), signal: true });
    const rec = await recPromise;
    expect(rec.level()).toBeGreaterThan(0.5);
    expect(rec.seconds()).toBeLessThan(0.2);

    // Emit a second chunk (-0.5) and stop.
    env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(-0.5) });
    const blob = await rec.stop();
    expect(blob.type).toBe('audio/wav');
    expect(env.nodes[0].port.posted).toContainEqual({ type: 'flush' });
    expect(env.nodes[0].port.posted).toContainEqual({ type: 'stop' });
    expect(env.streams[0].track.stopped).toBe(true);
    expect(env.ctxClosed).toBe(false);
    expect(env.ctxSuspended).toBe(true);
    expect(env.suspendCalls).toBe(1);

    const wav = readWavHeader(await blob.arrayBuffer());
    expect(wav.riff).toBe('RIFF');
    expect(wav.wave).toBe('WAVE');
    expect(wav.channels).toBe(1);
    expect(wav.sampleRate).toBe(16000);
    expect(wav.bitsPerSample).toBe(16);
    expect(wav.samples.length).toBe(200);
    expect(wav.samples[0]).toBe(16383);
    expect(wav.samples[150]).toBe(-16384);
  });

  it('stays pending during CoreAudio leading zeros, then starts timer at 0 and omits leading silence', async () => {
    vi.useFakeTimers();
    const env = installEnv({ sampleRate: 48000, initialState: 'running' });

    let resolved = false;
    const recPromise = startRecording({ signalTimeoutMs: 1800 }).then((r) => {
      resolved = true;
      return r;
    });
    await flushMicrotasks();
    expect(env.nodes).toHaveLength(1);

    // Simulate 800 ms of pure zeros from Safari CoreAudio warmup.
    for (let i = 0; i < 8; i++) {
      env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(4800) });
      await vi.advanceTimersByTimeAsync(100);
      expect(resolved).toBe(false);
    }

    // Live audio finally arrives at t = 800 ms.
    env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.25), signal: true });
    const rec = await recPromise;
    expect(resolved).toBe(true);
    // Timer starts from live signal, NOT from mic press 800 ms earlier.
    expect(rec.seconds()).toBeCloseTo(0, 2);

    await vi.advanceTimersByTimeAsync(1200);
    expect(rec.seconds()).toBeCloseTo(1.2, 1);

    const blob = await rec.stop();
    const wav = readWavHeader(await blob.arrayBuffer());
    // Only the live 300 input samples (100 samples at 16 kHz) were accumulated — none of the 800 ms zeros.
    expect(wav.samples.length).toBe(100);
    expect(wav.samples[0]).toBe(Math.trunc(0.25 * 0x7fff));
  });

  it('starts recording after the safety timeout for a hardware-muted microphone and captures audio if unmuted later', async () => {
    vi.useFakeTimers();
    const env = installEnv({ sampleRate: 48000, initialState: 'running' });

    let resolved = false;
    const recPromise = startRecording({ signalTimeoutMs: 1800 }).then((r) => {
      resolved = true;
      return r;
    });
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(1700);
    expect(resolved).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    const rec = await recPromise;
    expect(resolved).toBe(true);
    expect(env.nodes[0].port.posted).toContainEqual({ type: 'force-live' });
    expect(rec.seconds()).toBeCloseTo(0, 3);
    expect(rec.level()).toBe(0);

    // User unmutes mic later: audio is captured and wave comes alive.
    env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.4) });
    expect(rec.level()).toBeGreaterThan(0.5);

    const blob = await rec.stop();
    const wav = readWavHeader(await blob.arrayBuffer());
    expect(wav.samples.length).toBe(100);
    expect(wav.samples[0]).toBe(Math.trunc(0.4 * 0x7fff));
  });

  it('cancels cleanly and immediately during first-sample wait, getUserMedia, and ctx.resume()', async () => {
    vi.useFakeTimers();
    // 1) Cancel while waiting for first non-zero sample.
    const env1 = installEnv({ initialState: 'running' });
    const ac1 = new AbortController();
    const p1 = startRecording({ signal: ac1.signal, signalTimeoutMs: 2000 });
    await flushMicrotasks();
    expect(env1.nodes).toHaveLength(1);
    ac1.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    expect(env1.streams[0].track.stopped).toBe(true);
    expect(env1.ctxSuspended).toBe(true);
    expect(env1.ctxClosed).toBe(false);
    expect(env1.nodes[0].disconnected).toBe(true);
    expect(env1.nodes[0].port.posted).toContainEqual({ type: 'stop' });

    // 2) Cancel while getUserMedia is still pending — late stream tracks are stopped on arrival.
    let resolveGum!: (s: MediaStream) => void;
    const late = makeStream();
    const env2 = installEnv({
      initialState: 'running',
      getUserMedia: () => new Promise<MediaStream>((r) => (resolveGum = r)),
    });
    const ac2 = new AbortController();
    const p2 = startRecording({ signal: ac2.signal });
    await flushMicrotasks();
    ac2.abort();
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
    expect(env2.ctxSuspended).toBe(true);
    expect(env2.ctxClosed).toBe(false);
    resolveGum(late.stream);
    await flushMicrotasks();
    expect(late.track.stopped).toBe(true);

    // 3) Cancel while ctx.resume() is pending — disposes the unfinished AudioContext cleanly.
    let releaseResume!: () => void;
    const env3 = installEnv({
      initialState: 'suspended',
      resumeGate: () => new Promise<void>((r) => (releaseResume = r)),
    });
    const ac3 = new AbortController();
    const p3 = startRecording({ signal: ac3.signal });
    await flushMicrotasks();
    ac3.abort();
    await expect(p3).rejects.toMatchObject({ name: 'AbortError' });
    expect(env3.streams[0].track.stopped).toBe(true);
    expect(env3.ctxClosed).toBe(true);
    releaseResume();
  });

  it('keeps browser getUserMedia AbortError as MicError(busy) when caller did not cancel', async () => {
    installEnv({
      getUserMedia: async () => {
        throw Object.assign(new Error('hardware busy'), { name: 'AbortError' });
      },
    });
    await expect(startRecording()).rejects.toBeInstanceOf(MicError);
    await expect(startRecording()).rejects.toMatchObject({ problem: 'busy' });
  });

  it('falls back to MediaRecorder when AudioWorklet fails, still waiting for first non-zero sample and supporting cancel/timeout', async () => {
    vi.useFakeTimers();
    const env = installEnv({ initialState: 'running', workletModule: 'fail' });

    let resolved = false;
    const recPromise = startRecording({ signalTimeoutMs: 1800 }).then((r) => {
      resolved = true;
      return r;
    });
    await flushMicrotasks();

    expect(env.mediaRecorders).toHaveLength(1);
    expect(env.analysers).toHaveLength(1);
    // MediaRecorder must NOT start while AnalyserNode only reports zeros.
    await vi.advanceTimersByTimeAsync(200);
    expect(resolved).toBe(false);
    expect(env.mediaRecorders[0].started).toBe(false);

    // Live audio appears on AnalyserNode → MediaRecorder starts and timer begins at 0.
    env.analysers[0].frame.fill(0.2);
    await vi.advanceTimersByTimeAsync(25);
    const rec = await recPromise;
    expect(resolved).toBe(true);
    expect(env.mediaRecorders[0].startCalls).toEqual([250]);
    expect(rec.seconds()).toBeCloseTo(0, 1);
    expect(rec.level()).toBeGreaterThan(0.5);

    env.mediaRecorders[0].emitChunk(new Blob(['opus-bytes'], { type: 'audio/webm;codecs=opus' }));
    const blob = await rec.stop();
    expect(blob.type).toBe('audio/webm;codecs=opus');
    expect(env.streams[0].track.stopped).toBe(true);
    // Worklet addModule failed on this context, so it is closed on stop rather than cached.
    expect(env.ctxClosed).toBe(true);

    // Cancel during AnalyserNode wait releases everything without starting MediaRecorder.
    const envCancel = installEnv({ initialState: 'running', workletModule: 'missing' });
    const ac = new AbortController();
    const pCancel = startRecording({ signal: ac.signal, signalTimeoutMs: 1800 });
    await flushMicrotasks();
    expect(envCancel.mediaRecorders[0].started).toBe(false);
    ac.abort();
    await expect(pCancel).rejects.toMatchObject({ name: 'AbortError' });
    expect(envCancel.mediaRecorders[0].started).toBe(false);
    expect(envCancel.streams[0].track.stopped).toBe(true);
    expect(envCancel.ctxSuspended).toBe(true);
    expect(envCancel.ctxClosed).toBe(false);

    // Safety timeout in MediaRecorder fallback starts recording for a muted mic.
    const envMuted = installEnv({ initialState: 'running', workletModule: 'missing' });
    const pMuted = startRecording({ signalTimeoutMs: 600 });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(620);
    const recMuted = await pMuted;
    expect(envMuted.mediaRecorders[0].started).toBe(true);
    recMuted.cancel();
    expect(envMuted.streams[0].track.stopped).toBe(true);
  });

  it('toWav returns audio/wav under VOICE_AUDIO_BYTES_MAX directly without decoding', async () => {
    const wav = new Blob([new Uint8Array(100)], { type: 'audio/wav' });
    expect(await toWav(wav)).toBe(wav);
    expect(wav.size).toBeLessThanOrEqual(VOICE_AUDIO_BYTES_MAX);
  });

  it('executes PCM_WORKLET_SOURCE processor: drops leading zeros, emits waking quantum immediately, mixes stereo, batches, flushes and stops', () => {
    let registeredName = '';
    let ProcessorCtor!: new (opts?: unknown) => {
      port: { onmessage: ((ev: { data: unknown }) => void) | null; postMessage: (data: unknown, transfer?: unknown[]) => void };
      process: (inputs: Float32Array[][]) => boolean;
    };
    const posted: Array<{ data: unknown; transfer?: unknown[] }> = [];
    class BaseAudioWorkletProcessor {
      port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        postMessage(data: unknown, transfer?: unknown[]) {
          posted.push({ data, transfer });
        },
      };
    }
    const registerProcessor = (name: string, ctor: typeof ProcessorCtor) => {
      registeredName = name;
      ProcessorCtor = ctor;
    };
    const run = new Function('AudioWorkletProcessor', 'registerProcessor', PCM_WORKLET_SOURCE);
    run(BaseAudioWorkletProcessor, registerProcessor);

    expect(registeredName).toBe(PCM_WORKLET_NAME);
    const proc = new ProcessorCtor({ processorOptions: { batchSize: 256 } });

    // Leading zeros produce zero messages.
    expect(proc.process([[new Float32Array(128)]])).toBe(true);
    expect(proc.process([[new Float32Array(128)]])).toBe(true);
    expect(posted).toHaveLength(0);

    // First non-zero stereo quantum flushes immediately, mixed to mono.
    const left = new Float32Array(128).fill(0.6);
    const right = new Float32Array(128).fill(0.2);
    expect(proc.process([[left, right]])).toBe(true);
    expect(posted).toHaveLength(1);
    const firstMsg = posted[0].data as { type: string; samples: Float32Array; signal: boolean };
    expect(firstMsg.type).toBe('pcm');
    expect(firstMsg.signal).toBe(true);
    expect(firstMsg.samples.length).toBe(128);
    expect(firstMsg.samples[0]).toBeCloseTo(0.4, 5);

    // Next two 128-sample quanta fill one 256-sample batch.
    expect(proc.process([[new Float32Array(128).fill(0.1)]])).toBe(true);
    expect(posted).toHaveLength(1);
    expect(proc.process([[new Float32Array(128).fill(0.2)]])).toBe(true);
    expect(posted).toHaveLength(2);
    const batchMsg = posted[1].data as { type: string; samples: Float32Array };
    expect(batchMsg.samples.length).toBe(256);
    expect(batchMsg.samples[0]).toBeCloseTo(0.1, 5);
    expect(batchMsg.samples[200]).toBeCloseTo(0.2, 5);

    // Partial tail (128 samples) is emitted by flush, followed by 'flushed'.
    expect(proc.process([[new Float32Array(128).fill(-0.3)]])).toBe(true);
    expect(posted).toHaveLength(2);
    proc.port.onmessage?.({ data: { type: 'flush' } });
    expect(posted).toHaveLength(4);
    expect((posted[2].data as { type: string; samples: Float32Array }).samples.length).toBe(128);
    expect(posted[3].data).toEqual({ type: 'flushed' });

    // stop causes process() to return false.
    proc.port.onmessage?.({ data: { type: 'stop' } });
    expect(proc.process([[new Float32Array(128).fill(0.5)]])).toBe(false);

    // force-live on a fresh muted processor lets zero quanta through.
    posted.length = 0;
    const muted = new ProcessorCtor({ processorOptions: { batchSize: 128 } });
    muted.port.onmessage?.({ data: { type: 'force-live' } });
    expect(muted.process([[new Float32Array(128)]])).toBe(true);
    expect(posted).toHaveLength(1);
    expect((posted[0].data as { samples: Float32Array }).samples.length).toBe(128);
  });
});

const UA_MAC_SAFARI_26 = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6.2 Safari/605.1.15';
const UA_MAC_SAFARI_18 = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const UA_IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const UA_MAC_CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const UA_MAC_FIREFOX = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:131.0) Gecko/20100101 Firefox/131.0';
const UA_MAC_EDGE = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0';
const UA_WIN_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const UA_ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';

describe('macOS Safari WebKit 320452 workaround and capture parity (T-330)', () => {
  it('enables standard echoCancellation only on desktop macOS Safari, leaving Chrome, Firefox, Edge and mobile unchanged', () => {
    expect(isMacSafari({ userAgent: UA_MAC_SAFARI_26, maxTouchPoints: 0 })).toBe(true);
    expect(isMacSafari({ userAgent: UA_MAC_SAFARI_18, maxTouchPoints: 0 })).toBe(true);
    expect(audioConstraints({ userAgent: UA_MAC_SAFARI_26, maxTouchPoints: 0 })).toEqual({
      audio: { echoCancellation: true, channelCount: 1 },
    });

    // iPadOS requesting desktop site sends a Macintosh UA with touch > 1 — must NOT trigger macOS workaround.
    expect(isMacSafari({ userAgent: UA_MAC_SAFARI_26, maxTouchPoints: 5 })).toBe(false);
    expect(isMacSafari({ userAgent: UA_IPHONE_SAFARI, maxTouchPoints: 5 })).toBe(false);
    expect(isMacSafari({ userAgent: UA_MAC_CHROME, maxTouchPoints: 0 })).toBe(false);
    expect(isMacSafari({ userAgent: UA_MAC_FIREFOX, maxTouchPoints: 0 })).toBe(false);
    expect(isMacSafari({ userAgent: UA_MAC_EDGE, maxTouchPoints: 0 })).toBe(false);
    expect(isMacSafari({ userAgent: UA_WIN_CHROME, maxTouchPoints: 0 })).toBe(false);
    expect(isMacSafari({ userAgent: UA_ANDROID_CHROME, maxTouchPoints: 5 })).toBe(false);
    expect(isMacSafari(undefined)).toBe(false);

    for (const env of [
      { userAgent: UA_MAC_SAFARI_26, maxTouchPoints: 5 },
      { userAgent: UA_IPHONE_SAFARI, maxTouchPoints: 5 },
      { userAgent: UA_MAC_CHROME, maxTouchPoints: 0 },
      { userAgent: UA_WIN_CHROME, maxTouchPoints: 0 },
      { userAgent: UA_ANDROID_CHROME, maxTouchPoints: 5 },
    ]) {
      expect(audioConstraints(env)).toEqual({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
        },
      });
    }
  });

  it('on desktop macOS Safari uses echoCancellation:true with AudioWorklet, waits through 900 ms VPIO warmup, keeps equal PCM before/after pause without gain boost', async () => {
    vi.useFakeTimers();
    const env = installEnv({
      sampleRate: 48000,
      initialState: 'running',
      userAgent: UA_MAC_SAFARI_26,
      maxTouchPoints: 0,
    });

    let resolved = false;
    const recPromise = startRecording({ signalTimeoutMs: 1800 }).then((r) => {
      resolved = true;
      return r;
    });
    await flushMicrotasks();

    // Requests standard echo cancellation so macOS Safari takes its prewarmed VPIO unit instead of interrupting HALOutput.
    expect(env.constraintsSeen).toEqual([{ audio: { echoCancellation: true, channelCount: 1 } }]);
    expect(env.nodes).toHaveLength(1);

    // Simulate 900 ms of leading VPIO warmup zeros: recording stays in "starting" state.
    for (let i = 0; i < 9; i++) {
      env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(4800) });
      await vi.advanceTimersByTimeAsync(100);
      expect(resolved).toBe(false);
    }

    // Tone at −32 dB arrives: live recording starts immediately with unmodified PCM amplitude.
    const amp = 10 ** (-32 / 20);
    const toneA = new Float32Array(300).fill(amp);
    env.nodes[0].port.emit({ type: 'pcm', samples: toneA, signal: true });
    const rec = await recPromise;
    expect(resolved).toBe(true);
    expect(rec.seconds()).toBeCloseTo(0, 2);
    const levelBefore = rec.level();
    expect(levelBefore).toBeCloseTo(levelOf(toneA), 5);

    // Silence pause: level drops to 0.
    env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300) });
    expect(rec.level()).toBe(0);

    // Identical −32 dB tone after pause: identical level and identical WAV sample values (no hidden gain).
    const toneB = new Float32Array(300).fill(amp);
    env.nodes[0].port.emit({ type: 'pcm', samples: toneB });
    const levelAfter = rec.level();
    expect(levelAfter).toBeCloseTo(levelBefore, 5);

    const blob = await rec.stop();
    expect(blob.type).toBe('audio/wav');
    const wav = readWavHeader(await blob.arrayBuffer());
    expect(wav.sampleRate).toBe(16000);
    expect(wav.samples.length).toBe(300); // 100 toneA + 100 silence + 100 toneB (none of the 900 ms warmup zeros)
    const expectedInt16 = Math.trunc(amp * 0x7fff);
    expect(wav.samples[0]).toBe(expectedInt16);
    expect(wav.samples[150]).toBe(0);
    expect(wav.samples[250]).toBe(expectedInt16);
  });

  it('supports cancel during startup, MediaRecorder fallback, and repeated recording on desktop macOS Safari', async () => {
    vi.useFakeTimers();

    // 1) Cancel during VPIO warmup on macOS Safari releases tracks and context immediately.
    const envCancel = installEnv({ initialState: 'running', userAgent: UA_MAC_SAFARI_26, maxTouchPoints: 0 });
    const ac = new AbortController();
    const pCancel = startRecording({ signal: ac.signal, signalTimeoutMs: 1800 });
    await flushMicrotasks();
    expect(envCancel.constraintsSeen).toEqual([{ audio: { echoCancellation: true, channelCount: 1 } }]);
    ac.abort();
    await expect(pCancel).rejects.toMatchObject({ name: 'AbortError' });
    expect(envCancel.streams[0].track.stopped).toBe(true);
    expect(envCancel.ctxSuspended).toBe(true);
    expect(envCancel.ctxClosed).toBe(false);

    // 2) MediaRecorder fallback on macOS Safari still keeps echoCancellation: true and waits for first live sample.
    const envFallback = installEnv({
      initialState: 'running',
      workletModule: 'fail',
      userAgent: UA_MAC_SAFARI_26,
      maxTouchPoints: 0,
    });
    const pFallback = startRecording({ signalTimeoutMs: 1800 });
    await flushMicrotasks();
    expect(envFallback.constraintsSeen).toEqual([{ audio: { echoCancellation: true, channelCount: 1 } }]);
    expect(envFallback.mediaRecorders[0].started).toBe(false);
    envFallback.analysers[0].frame.fill(0.15);
    await vi.advanceTimersByTimeAsync(25);
    const recFallback = await pFallback;
    expect(envFallback.mediaRecorders[0].started).toBe(true);
    recFallback.cancel();
    expect(envFallback.streams[0].track.stopped).toBe(true);

    // 3) Repeated start on macOS Safari reuses the suspended AudioContext + loaded worklet across both runs.
    const envRepeat = installEnv({ initialState: 'running', userAgent: UA_MAC_SAFARI_26, maxTouchPoints: 0 });
    const p1 = startRecording({ signalTimeoutMs: 1800 });
    await flushMicrotasks();
    envRepeat.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
    const r1 = await p1;
    const b1 = await r1.stop();
    expect(readWavHeader(await b1.arrayBuffer()).samples.length).toBe(100);
    expect(envRepeat.streams[0].track.stopped).toBe(true);
    expect(envRepeat.ctxSuspended).toBe(true);

    const p2 = startRecording({ signalTimeoutMs: 1800 });
    await flushMicrotasks();
    expect(envRepeat.contexts).toHaveLength(1);
    expect(envRepeat.addModuleCalls).toBe(1);
    expect(envRepeat.nodes).toHaveLength(2);
    envRepeat.nodes[1].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.3), signal: true });
    const r2 = await p2;
    const b2 = await r2.stop();
    expect(readWavHeader(await b2.arrayBuffer()).samples.length).toBe(100);
    expect(envRepeat.streams[1].track.stopped).toBe(true);
    expect(envRepeat.constraintsSeen).toEqual([
      { audio: { echoCancellation: true, channelCount: 1 } },
      { audio: { echoCancellation: true, channelCount: 1 } },
    ]);
  });
});

const UA_ANDROID_TABLET = 'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const UA_ANDROID_FIREFOX = 'Mozilla/5.0 (Android 14; Mobile; rv:131.0) Gecko/131.0 Firefox/131.0';
const UA_LINUX_CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const dev = (deviceId: string, label: string, kind: MediaDeviceKind = 'audioinput'): AudioDeviceLike => ({
  kind,
  deviceId,
  label,
});

describe('Android Bluetooth built-in mic selection (T-340)', () => {
  it('detects Android UAs only and attaches exact deviceId to audioConstraints only when given', () => {
    expect(isAndroid({ userAgent: UA_ANDROID_CHROME, maxTouchPoints: 5 })).toBe(true);
    expect(isAndroid({ userAgent: UA_ANDROID_TABLET, maxTouchPoints: 5 })).toBe(true);
    expect(isAndroid({ userAgent: UA_ANDROID_FIREFOX, maxTouchPoints: 5 })).toBe(true);

    expect(isAndroid({ userAgent: UA_WIN_CHROME, maxTouchPoints: 0 })).toBe(false);
    expect(isAndroid({ userAgent: UA_MAC_SAFARI_26, maxTouchPoints: 0 })).toBe(false);
    expect(isAndroid({ userAgent: UA_MAC_SAFARI_26, maxTouchPoints: 5 })).toBe(false);
    expect(isAndroid({ userAgent: UA_IPHONE_SAFARI, maxTouchPoints: 5 })).toBe(false);
    expect(isAndroid({ userAgent: UA_LINUX_CHROME, maxTouchPoints: 0 })).toBe(false);
    expect(isAndroid(undefined)).toBe(false);

    expect(audioConstraints({ userAgent: UA_ANDROID_CHROME, maxTouchPoints: 5 }, 'spk-1')).toEqual({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
        deviceId: { exact: 'spk-1' },
      },
    });
    expect(audioConstraints({ userAgent: UA_ANDROID_CHROME, maxTouchPoints: 5 }, '')).toEqual({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    });
    expect(audioConstraints({ userAgent: UA_MAC_SAFARI_26, maxTouchPoints: 0 }, 'mic-1')).toEqual({
      audio: {
        echoCancellation: true,
        channelCount: 1,
        deviceId: { exact: 'mic-1' },
      },
    });
  });

  it('pickAndroidBuiltInMic prefers Speakerphone, falls back to Headset earpiece, and skips wired/USB/no-BT/unlabelled lists', () => {
    // Typical Android Chrome list with Bluetooth headset: prefers Speakerphone even if earpiece appears first.
    expect(
      pickAndroidBuiltInMic([
        dev('default', 'Default'),
        dev('ear-1', 'Headset earpiece'),
        dev('spk-1', 'Speakerphone'),
        dev('bt-1', 'Bluetooth headset'),
        dev('out-1', 'Wired headset', 'audiooutput'),
      ]),
    ).toBe('spk-1');

    // Falls back to Headset earpiece when Speakerphone is absent.
    expect(
      pickAndroidBuiltInMic([dev('default', 'Default'), dev('ear-1', 'Headset earpiece'), dev('bt-1', 'Bluetooth SCO')]),
    ).toBe('ear-1');

    // Skips virtual 'default'/'communications' entries and ignores Bluetooth speakerphone labels.
    expect(
      pickAndroidBuiltInMic([
        dev('default', 'Default - Speakerphone'),
        dev('communications', 'Speakerphone'),
        dev('bt-spk', 'Bluetooth Speakerphone'),
        dev('ear-2', 'Headset earpiece'),
      ]),
    ).toBe('ear-2');

    // Wired headset present alongside Bluetooth → keep default routing.
    expect(
      pickAndroidBuiltInMic([
        dev('default', 'Default'),
        dev('spk-1', 'Speakerphone'),
        dev('wired-1', 'Wired headset'),
        dev('bt-1', 'Bluetooth headset'),
      ]),
    ).toBeNull();

    // USB audio present alongside Bluetooth → keep default routing.
    expect(
      pickAndroidBuiltInMic([
        dev('default', 'Default'),
        dev('spk-1', 'Speakerphone'),
        dev('usb-1', 'USB audio'),
        dev('bt-1', 'Bluetooth headset'),
      ]),
    ).toBeNull();

    // No Bluetooth input (or Bluetooth only in audiooutput) → keep default routing.
    expect(
      pickAndroidBuiltInMic([
        dev('default', 'Default'),
        dev('spk-1', 'Speakerphone'),
        dev('ear-1', 'Headset earpiece'),
        dev('bt-out', 'Bluetooth headset', 'audiooutput'),
      ]),
    ).toBeNull();

    // Empty labels before first permission grant → null.
    expect(pickAndroidBuiltInMic([dev('', ''), dev('', '')])).toBeNull();

    // Bluetooth present but no built-in mic entry → null.
    expect(pickAndroidBuiltInMic([dev('default', 'Default'), dev('bt-1', 'Bluetooth headset')])).toBeNull();
  });

  it('on Android with Bluetooth headphones keeps AudioContext + ctx.resume() synchronous before enumerateDevices and selects Speakerphone', async () => {
    let resolveEnum!: (list: AudioDeviceLike[]) => void;
    const enumGate = new Promise<AudioDeviceLike[]>((r) => (resolveEnum = r));
    const env = installEnv({
      sampleRate: 48000,
      initialState: 'suspended',
      userAgent: UA_ANDROID_CHROME,
      maxTouchPoints: 5,
      enumerateDevices: () => enumGate,
    });

    const recPromise = startRecording({ signalTimeoutMs: 1800 });

    // AudioContext.resume() MUST have been invoked synchronously in the press gesture, before enumerateDevices settles.
    expect(env.resumeCalls).toBe(1);
    expect(env.enumerateDevices).toHaveBeenCalledTimes(1);
    expect(env.constraintsSeen).toHaveLength(0);

    resolveEnum([
      dev('default', 'Default'),
      dev('spk-1', 'Speakerphone'),
      dev('ear-1', 'Headset earpiece'),
      dev('bt-1', 'Bluetooth headset'),
    ]);
    await flushMicrotasks();

    expect(env.constraintsSeen).toEqual([
      {
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
          deviceId: { exact: 'spk-1' },
        },
      },
    ]);
    expect(env.nodes).toHaveLength(1);
    env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.3), signal: true });
    const rec = await recPromise;
    const blob = await rec.stop();
    expect(blob.type).toBe('audio/wav');
    expect(readWavHeader(await blob.arrayBuffer()).samples.length).toBe(100);
  });

  it('on Android selects Headset earpiece when Speakerphone is absent and keeps default when wired/USB or no Bluetooth', async () => {
    // 1) Earpiece fallback when Speakerphone is not listed.
    const envEar = installEnv({
      initialState: 'running',
      userAgent: UA_ANDROID_CHROME,
      maxTouchPoints: 5,
      enumerateDevices: async () => [dev('default', 'Default'), dev('ear-7', 'Headset earpiece'), dev('bt-1', 'Bluetooth headset')],
    });
    const pEar = startRecording({ signalTimeoutMs: 1800 });
    await flushMicrotasks();
    expect(envEar.constraintsSeen).toEqual([
      {
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
          deviceId: { exact: 'ear-7' },
        },
      },
    ]);
    envEar.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
    (await pEar).cancel();

    // 2) Wired headset present with Bluetooth → default constraints (no deviceId).
    const envWired = installEnv({
      initialState: 'running',
      userAgent: UA_ANDROID_CHROME,
      maxTouchPoints: 5,
      enumerateDevices: async () => [
        dev('default', 'Default'),
        dev('spk-1', 'Speakerphone'),
        dev('wired-1', 'Wired headset'),
        dev('bt-1', 'Bluetooth headset'),
      ],
    });
    const pWired = startRecording({ signalTimeoutMs: 1800 });
    await flushMicrotasks();
    expect(envWired.constraintsSeen).toEqual([
      { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } },
    ]);
    envWired.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
    (await pWired).cancel();

    // 3) USB audio present with Bluetooth → default constraints (no deviceId).
    const envUsb = installEnv({
      initialState: 'running',
      userAgent: UA_ANDROID_CHROME,
      maxTouchPoints: 5,
      enumerateDevices: async () => [
        dev('default', 'Default'),
        dev('spk-1', 'Speakerphone'),
        dev('usb-1', 'USB audio'),
        dev('bt-1', 'Bluetooth headset'),
      ],
    });
    const pUsb = startRecording({ signalTimeoutMs: 1800 });
    await flushMicrotasks();
    expect(envUsb.constraintsSeen).toEqual([
      { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } },
    ]);
    envUsb.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
    (await pUsb).cancel();
  });

  it('falls back safely to default getUserMedia on OverconstrainedError, NotFoundError, missing/failing enumerateDevices, or empty labels', async () => {
    for (const errName of ['OverconstrainedError', 'NotFoundError'] as const) {
      let calls = 0;
      const fallbackStream = makeStream();
      const env = installEnv({
        initialState: 'running',
        userAgent: UA_ANDROID_CHROME,
        maxTouchPoints: 5,
        enumerateDevices: async () => [dev('spk-1', 'Speakerphone'), dev('bt-1', 'Bluetooth headset')],
        getUserMedia: async (c) => {
          calls++;
          if (calls === 1) {
            expect((c.audio as MediaTrackConstraints).deviceId).toEqual({ exact: 'spk-1' });
            throw Object.assign(new Error('device unavailable'), { name: errName });
          }
          return fallbackStream.stream;
        },
      });
      const p = startRecording({ signalTimeoutMs: 1800 });
      await flushMicrotasks();
      expect(env.constraintsSeen).toEqual([
        {
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 1,
            deviceId: { exact: 'spk-1' },
          },
        },
        {
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 1,
          },
        },
      ]);
      env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
      const rec = await p;
      rec.cancel();
      expect(fallbackStream.track.stopped).toBe(true);
    }

    // NotAllowedError must NOT retry getUserMedia a second time.
    const envDenied = installEnv({
      initialState: 'running',
      userAgent: UA_ANDROID_CHROME,
      maxTouchPoints: 5,
      enumerateDevices: async () => [dev('spk-1', 'Speakerphone'), dev('bt-1', 'Bluetooth headset')],
      getUserMedia: async () => {
        throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
      },
    });
    await expect(startRecording()).rejects.toMatchObject({ problem: 'denied' });
    expect(envDenied.constraintsSeen).toHaveLength(1);
    expect(envDenied.ctxSuspended).toBe(true);

    // enumerateDevices missing, rejecting, or returning empty labels → default getUserMedia without deviceId.
    for (const enumerateDevices of [
      undefined,
      async () => {
        throw new Error('enumerate failed');
      },
      async () => [dev('', ''), dev('', '')],
    ]) {
      const env = installEnv({
        initialState: 'running',
        userAgent: UA_ANDROID_CHROME,
        maxTouchPoints: 5,
        enumerateDevices,
      });
      const p = startRecording({ signalTimeoutMs: 1800 });
      await flushMicrotasks();
      expect(env.constraintsSeen).toEqual([
        { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } },
      ]);
      env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
      (await p).cancel();
    }
  });

  it('cancels cleanly during enumerateDevices and during targeted getUserMedia without fallback calls or leaked tracks', async () => {
    // 1) Abort while enumerateDevices() is pending: AudioContext closes and getUserMedia is never called.
    let resolveEnum!: (list: AudioDeviceLike[]) => void;
    const env1 = installEnv({
      initialState: 'running',
      userAgent: UA_ANDROID_CHROME,
      maxTouchPoints: 5,
      enumerateDevices: () => new Promise<AudioDeviceLike[]>((r) => (resolveEnum = r)),
    });
    const ac1 = new AbortController();
    const p1 = startRecording({ signal: ac1.signal });
    ac1.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    expect(env1.ctxSuspended).toBe(true);
    resolveEnum([dev('spk-1', 'Speakerphone'), dev('bt-1', 'Bluetooth headset')]);
    await flushMicrotasks();
    expect(env1.constraintsSeen).toHaveLength(0);

    // 2) Abort while getUserMedia(deviceId) is pending: stops late stream and does not retry default getUserMedia.
    let resolveGum!: (s: MediaStream) => void;
    const late = makeStream();
    const env2 = installEnv({
      initialState: 'running',
      userAgent: UA_ANDROID_CHROME,
      maxTouchPoints: 5,
      enumerateDevices: async () => [dev('spk-1', 'Speakerphone'), dev('bt-1', 'Bluetooth headset')],
      getUserMedia: () => new Promise<MediaStream>((r) => (resolveGum = r)),
    });
    const ac2 = new AbortController();
    const p2 = startRecording({ signal: ac2.signal });
    await flushMicrotasks();
    expect(env2.constraintsSeen).toHaveLength(1);
    ac2.abort();
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
    expect(env2.ctxSuspended).toBe(true);
    expect(env2.constraintsSeen).toHaveLength(1);
    resolveGum(late.stream);
    await flushMicrotasks();
    expect(late.track.stopped).toBe(true);
  });

  it('does not call enumerateDevices or change constraints on Windows, macOS Safari, iPhone or iPad', async () => {
    const btList = async () => [dev('spk-1', 'Speakerphone'), dev('bt-1', 'Bluetooth headset')];
    const cases = [
      {
        userAgent: UA_WIN_CHROME,
        maxTouchPoints: 0,
        expected: { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } },
      },
      {
        userAgent: UA_MAC_SAFARI_26,
        maxTouchPoints: 0,
        expected: { audio: { echoCancellation: true, channelCount: 1 } },
      },
      {
        userAgent: UA_IPHONE_SAFARI,
        maxTouchPoints: 5,
        expected: { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } },
      },
      {
        userAgent: UA_MAC_SAFARI_26,
        maxTouchPoints: 5,
        expected: { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } },
      },
    ];
    for (const c of cases) {
      const env = installEnv({
        initialState: 'running',
        userAgent: c.userAgent,
        maxTouchPoints: c.maxTouchPoints,
        enumerateDevices: btList,
      });
      const p = startRecording({ signalTimeoutMs: 1800 });
      // Non-Android must invoke getUserMedia synchronously without awaiting enumerateDevices.
      expect(env.enumerateDevices).not.toHaveBeenCalled();
      expect(env.constraintsSeen).toEqual([c.expected]);
      await flushMicrotasks();
      env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
      (await p).cancel();
    }
  });
});

const UA_MAC_SAFARI_27_3 = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3.1 Safari/605.1.15';
const UA_MAC_SAFARI_27_0 = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15';
const UA_MAC_SAFARI_28 = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/28.1 Safari/605.1.15';
const UA_MAC_SAFARI_BAD_VER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/beta Safari/605.1.15';
const UA_MAC_SAFARI_NO_VER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari/605.1.15';

describe('Safari 27+ raw capture and AudioContext/AudioWorklet reuse (T-366)', () => {
  it('parses Safari major versions and limits the WebKit 320452 echoCancellation workaround to desktop macOS Safari < 27 or unparseable version', () => {
    expect(safariMajorVersion(UA_MAC_SAFARI_27_3)).toBe(27);
    expect(safariMajorVersion(UA_MAC_SAFARI_27_0)).toBe(27);
    expect(safariMajorVersion(UA_MAC_SAFARI_28)).toBe(28);
    expect(safariMajorVersion(UA_MAC_SAFARI_26)).toBe(26);
    expect(safariMajorVersion(UA_MAC_SAFARI_18)).toBe(18);
    expect(safariMajorVersion('Version/27 Safari/605.1.15')).toBe(27);
    expect(safariMajorVersion('Version/27')).toBe(27);
    expect(safariMajorVersion(UA_MAC_SAFARI_BAD_VER)).toBeNull();
    expect(safariMajorVersion(UA_MAC_SAFARI_NO_VER)).toBeNull();
    expect(safariMajorVersion('Version/27beta Safari/605.1.15')).toBeNull();
    expect(safariMajorVersion('')).toBeNull();

    // Desktop macOS Safari 27+ is still macOS Safari, but no longer needs the VPIO workaround.
    for (const ua of [UA_MAC_SAFARI_27_3, UA_MAC_SAFARI_27_0, UA_MAC_SAFARI_28]) {
      const env = { userAgent: ua, maxTouchPoints: 0 };
      expect(isMacSafari(env)).toBe(true);
      expect(needsMacSafariEchoWorkaround(env)).toBe(false);
      expect(audioConstraints(env)).toEqual({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
        },
      });
    }

    // Desktop macOS Safari < 27 and unparseable versions safely keep the workaround.
    for (const ua of [UA_MAC_SAFARI_26, UA_MAC_SAFARI_18, UA_MAC_SAFARI_BAD_VER, UA_MAC_SAFARI_NO_VER]) {
      const env = { userAgent: ua, maxTouchPoints: 0 };
      expect(isMacSafari(env)).toBe(true);
      expect(needsMacSafariEchoWorkaround(env)).toBe(true);
      expect(audioConstraints(env)).toEqual({
        audio: { echoCancellation: true, channelCount: 1 },
      });
    }

    // iPadOS with Safari 27 or Safari 26 desktop UA (maxTouchPoints > 1) never triggers the macOS workaround.
    expect(needsMacSafariEchoWorkaround({ userAgent: UA_MAC_SAFARI_27_3, maxTouchPoints: 5 })).toBe(false);
    expect(needsMacSafariEchoWorkaround({ userAgent: UA_MAC_SAFARI_26, maxTouchPoints: 5 })).toBe(false);
  });

  it('uses raw constraints in startRecording on desktop macOS Safari 27.3.1 while reusing AudioContext and AudioWorklet across recordings', async () => {
    const env = installEnv({
      sampleRate: 48000,
      initialState: 'suspended',
      userAgent: UA_MAC_SAFARI_27_3,
      maxTouchPoints: 0,
    });

    // Recording 1: creates AudioContext, loads worklet once, stops tracks and suspends context on stop.
    const p1 = startRecording({ signalTimeoutMs: 1800 });
    await flushMicrotasks();
    expect(env.constraintsSeen).toEqual([
      { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } },
    ]);
    expect(env.contexts).toHaveLength(1);
    expect(env.addModuleCalls).toBe(1);
    expect(env.createdUrls).toHaveLength(1);
    expect(env.resumeCalls).toBe(1);

    env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.4), signal: true });
    const rec1 = await p1;
    const blob1 = await rec1.stop();
    expect(readWavHeader(await blob1.arrayBuffer()).samples.length).toBe(100);
    expect(env.streams[0].track.stopped).toBe(true);
    expect(env.sources[0].disconnected).toBe(true);
    expect(env.nodes[0].disconnected).toBe(true);
    expect(env.sinks[0].disconnected).toBe(true);
    expect(env.contexts[0].closed).toBe(false);
    expect(env.contexts[0].state).toBe('suspended');
    expect(env.contexts[0].suspendCalls).toBe(1);

    // Recording 2: reuses the SAME AudioContext and loaded worklet (no second addModule/Blob URL), still waits for live signal.
    let rec2Resolved = false;
    const p2 = startRecording({ signalTimeoutMs: 1800 }).then((r) => {
      rec2Resolved = true;
      return r;
    });
    // ctx.resume() was called synchronously inside startRecording before any await.
    expect(env.contexts).toHaveLength(1);
    expect(env.contexts[0].resumeCalls).toBe(2);
    await flushMicrotasks();
    expect(env.addModuleCalls).toBe(1);
    expect(env.createdUrls).toHaveLength(1);
    expect(env.nodes).toHaveLength(2);
    // Leading zeros still hold recording 2 until first non-zero sample (T-315 protection intact).
    env.nodes[1].port.emit({ type: 'pcm', samples: new Float32Array(4800) });
    await flushMicrotasks();
    expect(rec2Resolved).toBe(false);

    env.nodes[1].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(-0.25), signal: true });
    const rec2 = await p2;
    expect(rec2Resolved).toBe(true);
    rec2.cancel();
    expect(env.streams[1].track.stopped).toBe(true);
    expect(env.sources[1].disconnected).toBe(true);
    expect(env.nodes[1].disconnected).toBe(true);
    expect(env.sinks[1].disconnected).toBe(true);
    expect(env.contexts[0].closed).toBe(false);
    expect(env.contexts[0].state).toBe('suspended');
    expect(env.contexts[0].suspendCalls).toBe(2);
  });

  it('cleanly resumes when a second recording starts while ctx.suspend() from the first is still in flight', async () => {
    let finishSuspend!: () => void;
    let suspendPending = true;
    const env = installEnv({
      initialState: 'running',
      onSuspend: async (_idx, call) => {
        if (call === 1 && suspendPending) {
          await new Promise<void>((r) => (finishSuspend = r));
          suspendPending = false;
        }
      },
    });

    const p1 = startRecording({ signalTimeoutMs: 1800 });
    await flushMicrotasks();
    env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
    const r1 = await p1;
    r1.cancel();
    expect(env.streams[0].track.stopped).toBe(true);
    expect(env.contexts[0].suspendCalls).toBe(1);

    // Start recording 2 BEFORE suspend() from recording 1 resolves.
    const p2 = startRecording({ signalTimeoutMs: 1800 });
    expect(env.contexts).toHaveLength(1);
    expect(env.contexts[0].resumeCalls).toBe(1);
    finishSuspend();
    await flushMicrotasks(16);

    expect(env.contexts).toHaveLength(1);
    expect(env.contexts[0].state).toBe('running');
    expect(env.nodes).toHaveLength(2);
    env.nodes[1].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.3), signal: true });
    const r2 = await p2;
    r2.cancel();
    expect(env.streams[1].track.stopped).toBe(true);
  });

  it('recreates AudioContext and reloads worklet when cached context is closed, resume() fails/times out, node creation throws, or suspend() fails', async () => {
    // 1) Cached context closed externally before next start.
    {
      const env = installEnv({ initialState: 'running' });
      const p1 = startRecording({ signalTimeoutMs: 1800 });
      await flushMicrotasks();
      env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
      (await p1).cancel();
      await flushMicrotasks();
      expect(env.contexts[0].state).toBe('suspended');

      env.contexts[0].setState('closed');
      const p2 = startRecording({ signalTimeoutMs: 1800 });
      await flushMicrotasks();
      expect(env.contexts).toHaveLength(2);
      expect(env.addModuleCalls).toBe(2);
      env.nodes[1].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.3), signal: true });
      const r2 = await p2;
      r2.cancel();
      expect(env.streams[1].track.stopped).toBe(true);
      expect(env.contexts[1].state).toBe('suspended');
    }

    // 2) Reused context rejects resume() → closes broken context and recreates fresh.
    {
      const env = installEnv({
        initialState: 'suspended',
        onResume: async (ctxIndex, call) => {
          if (ctxIndex === 0 && call >= 2) throw new Error('InvalidStateError');
        },
      });
      const p1 = startRecording({ signalTimeoutMs: 1800 });
      await flushMicrotasks();
      env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
      (await p1).cancel();
      await flushMicrotasks();

      const p2 = startRecording({ signalTimeoutMs: 1800 });
      await flushMicrotasks(16);
      expect(env.contexts).toHaveLength(2);
      expect(env.contexts[0].closed).toBe(true);
      expect(env.contexts[1].state).toBe('running');
      expect(env.addModuleCalls).toBe(2);
      env.nodes[1].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.3), signal: true });
      const r2 = await p2;
      r2.cancel();
      expect(env.streams[1].track.stopped).toBe(true);
    }

    // 3) Reused context hangs resume() (timeout) → closes broken context and recreates fresh.
    {
      vi.useFakeTimers();
      const env = installEnv({
        initialState: 'suspended',
        onResume: async (ctxIndex, call) => {
          if (ctxIndex === 0 && call >= 2) {
            await new Promise<void>(() => {});
          }
        },
      });
      const p1 = startRecording({ signalTimeoutMs: 1800 });
      await flushMicrotasks();
      env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
      (await p1).cancel();
      await flushMicrotasks();

      const p2 = startRecording({ signalTimeoutMs: 1800 });
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(1550);
      await flushMicrotasks(16);
      expect(env.contexts).toHaveLength(2);
      expect(env.contexts[0].closed).toBe(true);
      expect(env.contexts[1].state).toBe('running');
      env.nodes[1].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.3), signal: true });
      const r2 = await p2;
      r2.cancel();
      expect(env.streams[1].track.stopped).toBe(true);
      vi.useRealTimers();
    }

    // 4) Reused context throws during node creation/connection → closes broken context and recreates fresh.
    {
      let createCount = 0;
      const env = installEnv({
        initialState: 'running',
        onCreateWorkletNode: (ctxIndex) => {
          createCount++;
          if (ctxIndex === 0 && createCount === 2) throw new Error('worklet node lost');
        },
      });
      const p1 = startRecording({ signalTimeoutMs: 1800 });
      await flushMicrotasks();
      env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
      (await p1).cancel();
      await flushMicrotasks();

      const p2 = startRecording({ signalTimeoutMs: 1800 });
      await flushMicrotasks(16);
      expect(env.contexts).toHaveLength(2);
      expect(env.contexts[0].closed).toBe(true);
      expect(env.sources[1].disconnected).toBe(true);
      expect(env.nodes).toHaveLength(2);
      expect(env.nodes[1].ctxIndex).toBe(1);
      env.nodes[1].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.35), signal: true });
      const r2 = await p2;
      const b2 = await r2.stop();
      expect(b2.type).toBe('audio/wav');
      expect(env.streams[1].track.stopped).toBe(true);
    }

    // 5) ctx.suspend() rejection on stop/cancel closes & evicts the broken context so the next start creates fresh.
    {
      const env = installEnv({
        initialState: 'running',
        onSuspend: async (ctxIndex) => {
          if (ctxIndex === 0) throw new Error('suspend failed');
        },
      });
      const p1 = startRecording({ signalTimeoutMs: 1800 });
      await flushMicrotasks();
      env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
      (await p1).cancel();
      await flushMicrotasks();
      expect(env.contexts[0].closed).toBe(true);

      const p2 = startRecording({ signalTimeoutMs: 1800 });
      await flushMicrotasks();
      expect(env.contexts).toHaveLength(2);
      env.nodes[1].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.3), signal: true });
      (await p2).cancel();
      expect(env.streams[1].track.stopped).toBe(true);
    }

    // 6) Cached context becomes closed during getUserMedia → closes broken context and recreates fresh.
    {
      let gumCalls = 0;
      const env = installEnv({
        initialState: 'running',
        getUserMedia: async () => {
          gumCalls++;
          if (gumCalls === 2) env.contexts[0].setState('closed');
          const s = makeStream();
          env.streams.push(s);
          return s.stream;
        },
      });
      const p1 = startRecording({ signalTimeoutMs: 1800 });
      await flushMicrotasks();
      env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
      (await p1).cancel();
      await flushMicrotasks();

      const p2 = startRecording({ signalTimeoutMs: 1800 });
      await flushMicrotasks(16);
      expect(env.contexts).toHaveLength(2);
      expect(env.contexts[0].closed).toBe(true);
      expect(env.contexts[1].state).toBe('running');
      env.nodes[1].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.3), signal: true });
      (await p2).cancel();
      expect(env.streams[1].track.stopped).toBe(true);
    }
  });

  it('on Android Bluetooth repeated recording keeps ctx.resume() synchronous before enumerateDevices and reuses AudioContext', async () => {
    let resolveEnum2!: (list: AudioDeviceLike[]) => void;
    let enumCall = 0;
    const btDevices = [
      dev('default', 'Default'),
      dev('spk-1', 'Speakerphone'),
      dev('ear-1', 'Headset earpiece'),
      dev('bt-1', 'Bluetooth headset'),
    ];
    const env = installEnv({
      initialState: 'suspended',
      userAgent: UA_ANDROID_CHROME,
      maxTouchPoints: 5,
      enumerateDevices: () => {
        enumCall++;
        if (enumCall === 1) return Promise.resolve(btDevices);
        return new Promise<AudioDeviceLike[]>((r) => (resolveEnum2 = r));
      },
    });

    // First recording
    const p1 = startRecording({ signalTimeoutMs: 1800 });
    expect(env.contexts).toHaveLength(1);
    expect(env.contexts[0].resumeCalls).toBe(1);
    await flushMicrotasks();
    env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.2), signal: true });
    (await p1).cancel();
    expect(env.contexts[0].state).toBe('suspended');
    expect(env.streams[0].track.stopped).toBe(true);

    // Second recording: reuses AudioContext and invokes ctx.resume() synchronously BEFORE enumerateDevices settles.
    const p2 = startRecording({ signalTimeoutMs: 1800 });
    expect(env.contexts).toHaveLength(1);
    expect(env.contexts[0].resumeCalls).toBe(2);
    expect(env.constraintsSeen).toHaveLength(1);

    resolveEnum2(btDevices);
    await flushMicrotasks();
    expect(env.addModuleCalls).toBe(1);
    expect(env.constraintsSeen).toHaveLength(2);
    expect((env.constraintsSeen[1].audio as MediaTrackConstraints).deviceId).toEqual({ exact: 'spk-1' });
    env.nodes[1].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.25), signal: true });
    const r2 = await p2;
    r2.cancel();
    expect(env.streams[1].track.stopped).toBe(true);
  });

  it('notifies onEnded on unexpected track loss in both AudioWorklet and MediaRecorder paths, and ignores intentional stop/cancel (T-422)', async () => {
    // 1) AudioWorklet path: unexpected track ended fires onEnded once
    {
      const env = installEnv({ initialState: 'running' });
      const onEnded = vi.fn();
      const p = startRecording({ signalTimeoutMs: 1800, onEnded });
      await flushMicrotasks();
      env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.25), signal: true });
      const rec = await p;

      env.streams[0].track.fireEnded();
      env.streams[0].track.fireEnded();
      expect(onEnded).toHaveBeenCalledTimes(1);
      rec.cancel();
    }

    // 2) AudioWorklet path: intentional stop/cancel detaches listener and never fires onEnded
    {
      const env = installEnv({ initialState: 'running' });
      const onEnded = vi.fn();
      const p = startRecording({ signalTimeoutMs: 1800, onEnded });
      await flushMicrotasks();
      env.nodes[0].port.emit({ type: 'pcm', samples: new Float32Array(300).fill(0.25), signal: true });
      const rec = await p;
      await rec.stop();
      env.streams[0].track.fireEnded();
      expect(onEnded).not.toHaveBeenCalled();
    }

    // 3) MediaRecorder fallback path: unexpected track ended fires onEnded once
    {
      const env = installEnv({ initialState: 'running', workletModule: 'missing', mediaRecorder: true });
      const onEnded = vi.fn();
      const p = startRecording({ signalTimeoutMs: 0, onEnded });
      await flushMicrotasks(12);
      const rec = await p;
      env.streams[0].track.fireEnded();
      expect(onEnded).toHaveBeenCalledTimes(1);
      rec.cancel();
    }
  });
});
