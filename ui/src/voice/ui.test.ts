import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ROUTES, type VoiceStatus } from '@shared/api';
import { rest } from '../api';
import {
  FloatingChatVoice,
  MicButton,
  STARTING_LABEL_DELAY_MS,
  VoiceBar,
  canAttachChunking,
  chatVoice,
  createMicPressController,
  shouldForwardVoiceChunkEvent,
  voiceBarLabel,
  type VoiceInput,
} from '../components/chat/Voice';
import { setState } from '../store';

function makeFakeWindow() {
  const listeners = new Map<string, Set<EventListener>>();
  const win = {
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      const cb = typeof fn === 'function' ? fn : (e: Event) => fn.handleEvent(e);
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      const cb = typeof fn === 'function' ? fn : (e: Event) => fn.handleEvent(e);
      listeners.get(type)?.delete(cb);
    },
    dispatch(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        listeners.get(type)?.delete(fn);
        fn({} as Event);
      }
    },
    count(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
  return win;
}

function makeVoice(over: Partial<VoiceInput> = {}): VoiceInput {
  return {
    phase: { kind: 'starting' },
    secs: 0,
    problem: null,
    chunked: null,
    start: () => {},
    stop: () => {},
    cancel: () => {},
    retry: () => {},
    retryWhole: () => {},
    dismiss: () => {},
    ...over,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('MicButton mouse pointerdown start without double invocation (T-366)', () => {
  it('starts immediately on left mouse pointerdown with preventDefault and suppresses the paired click', () => {
    const win = makeFakeWindow();
    const ctrl = createMicPressController(win as unknown as Window);
    const onStart = vi.fn();
    const preventDefault = vi.fn();

    ctrl.onPointerDown({ pointerType: 'mouse', button: 0, preventDefault }, false, onStart);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onStart).toHaveBeenCalledTimes(1);

    // Paired browser click right after pointerup must NOT trigger a second start.
    win.dispatch('pointerup');
    ctrl.onClick({ detail: 1 }, false, onStart);
    expect(onStart).toHaveBeenCalledTimes(1);
    ctrl.dispose();
  });

  it('ignores non-primary mouse buttons and disabled state', () => {
    const win = makeFakeWindow();
    const ctrl = createMicPressController(win as unknown as Window);
    const onStart = vi.fn();

    for (const button of [1, 2]) {
      const preventDefault = vi.fn();
      ctrl.onPointerDown({ pointerType: 'mouse', button, preventDefault }, false, onStart);
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(onStart).not.toHaveBeenCalled();
    }

    const preventDefault = vi.fn();
    ctrl.onPointerDown({ pointerType: 'mouse', button: 0, preventDefault }, true, onStart);
    ctrl.onClick({ detail: 1 }, true, onStart);
    expect(onStart).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it('leaves touch, pen, and keyboard activation on onClick without starting on pointerdown', () => {
    const win = makeFakeWindow();
    const ctrl = createMicPressController(win as unknown as Window);
    const onStart = vi.fn();

    for (const pointerType of ['touch', 'pen'] as const) {
      const preventDefault = vi.fn();
      ctrl.onPointerDown({ pointerType, button: 0, preventDefault }, false, onStart);
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(onStart).not.toHaveBeenCalled();
      ctrl.onClick({ detail: 1 }, false, onStart);
      expect(onStart).toHaveBeenCalledTimes(1);
      onStart.mockClear();
    }

    // Keyboard Enter/Space fires click with detail === 0 and no pointerdown.
    ctrl.onClick({ detail: 0 }, false, onStart);
    expect(onStart).toHaveBeenCalledTimes(1);
    ctrl.dispose();
  });

  it('does not swallow a later click when a mouse press is released outside the button (no paired click)', () => {
    vi.useFakeTimers();
    const win = makeFakeWindow();
    const ctrl = createMicPressController(win as unknown as Window);
    const onStart = vi.fn();

    // Mouse down starts, then user drags cursor off the button and releases (pointerup, no click).
    ctrl.onPointerDown({ pointerType: 'mouse', button: 0, preventDefault: vi.fn() }, false, onStart);
    expect(onStart).toHaveBeenCalledTimes(1);
    win.dispatch('pointerup');
    vi.runAllTimers();

    // Next click (e.g. touch, keyboard, or synthetic) must still work.
    ctrl.onClick({ detail: 1 }, false, onStart);
    expect(onStart).toHaveBeenCalledTimes(2);

    // Keyboard activation (detail === 0) also works even before pointerup macrotask.
    ctrl.onPointerDown({ pointerType: 'mouse', button: 0, preventDefault: vi.fn() }, false, onStart);
    expect(onStart).toHaveBeenCalledTimes(3);
    ctrl.onClick({ detail: 0 }, false, onStart);
    expect(onStart).toHaveBeenCalledTimes(4);

    ctrl.dispose();
    expect(win.count('pointerup')).toBe(0);
    expect(win.count('pointercancel')).toBe(0);
  });

  it('renders MicButton with accessible label and hotkey tooltip', () => {
    const html = renderToStaticMarkup(createElement(MicButton, { onStart: () => {}, hotkey: 'Alt+Q' }));
    expect(html).toContain('aria-label="Голосовой ввод"');
    expect(html).toContain('title="Сказать голосом (Alt+Q)"');
  });
});

describe('VoiceBar delayed «Включаю микрофон…» label (T-366)', () => {
  it('uses a ~150 ms delay and keeps the bar calm before the delay expires', () => {
    expect(STARTING_LABEL_DELAY_MS).toBe(150);

    // Before 150 ms in starting phase: no flashing label and no premature 0:00 timer.
    expect(voiceBarLabel({ kind: 'starting' }, 0, null, false)).toBe('');
    // After 150 ms in starting phase: shows «Включаю микрофон…».
    expect(voiceBarLabel({ kind: 'starting' }, 0, null, true)).toBe('Включаю микрофон…');

    // Recording phase begins timer strictly at live signal (0:00), ignoring stale showStartingLabel.
    const rec = { level: () => 0, seconds: () => 0, stop: async () => new Blob(), cancel: () => {} };
    expect(voiceBarLabel({ kind: 'recording', rec }, 0, null, true)).toBe('0:00');
    expect(voiceBarLabel({ kind: 'recording', rec }, 7, null, false)).toBe('0:07');
    expect(voiceBarLabel({ kind: 'busy', then: 'field' }, 7, null, false)).toBe('Распознаю…');
  });

  it('renders VoiceBar without «Включаю микрофон…» or «0:00» on initial entry into starting phase', () => {
    const html = renderToStaticMarkup(createElement(VoiceBar, { v: makeVoice({ phase: { kind: 'starting' }, secs: 0 }), touch: false }));
    expect(html).toContain('class="vb-time"');
    expect(html).not.toContain('Включаю микрофон…');
    expect(html).not.toContain('0:00');
    // Stop and send buttons remain aria-disabled until live recording starts (T-315 protection intact).
    expect(html).toContain('aria-disabled="true"');
  });

  it('forwards browser-side chunk diagnostics (including empty_chunk acoustics, chunk_skipped and dictation_summary) without duplicating server fallback outcomes (T-411)', () => {
    expect(shouldForwardVoiceChunkEvent({ kind: 'tail_skipped', chunk_index: 1, duration_ms: 400 })).toBe(true);
    expect(shouldForwardVoiceChunkEvent({ kind: 'chunk_skipped', chunk_index: 1, duration_ms: 5000 })).toBe(true);
    expect(shouldForwardVoiceChunkEvent({ kind: 'empty_chunk', chunk_index: 2, duration_ms: 10200, may_speak: true })).toBe(true);
    expect(shouldForwardVoiceChunkEvent({ kind: 'empty_chunk', chunk_index: 2, duration_ms: 10200, may_speak: false })).toBe(true);
    expect(shouldForwardVoiceChunkEvent({ kind: 'dictation_summary', chunk_index: 0, duration_ms: 25000, outcome: 'ok' })).toBe(true);
    expect(shouldForwardVoiceChunkEvent({ kind: 'auto_fallback_whole', chunk_index: 1, duration_ms: 5000, outcome: 'started' })).toBe(true);
    expect(shouldForwardVoiceChunkEvent({ kind: 'auto_fallback_whole', chunk_index: 1, duration_ms: 5000, outcome: 'cancelled' })).toBe(true);
    expect(shouldForwardVoiceChunkEvent({ kind: 'auto_fallback_whole', chunk_index: 1, duration_ms: 5000, outcome: 'ok' })).toBe(false);
    expect(shouldForwardVoiceChunkEvent({ kind: 'auto_fallback_whole', chunk_index: 1, duration_ms: 5000, outcome: 'empty' })).toBe(false);
    expect(shouldForwardVoiceChunkEvent({ kind: 'auto_fallback_whole', chunk_index: 1, duration_ms: 5000, outcome: 'error' })).toBe(false);
    expect(shouldForwardVoiceChunkEvent({ kind: 'auto_fallback_whole', chunk_index: 1, duration_ms: 5000, outcome: 'refused' })).toBe(false);
  });

  it('routes local and online whole, chunk and fallback transcriptions to their exact endpoints (T-413)', async () => {
    const urls: string[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ text: 'ок' }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    try {
      const wav = new Blob(['RIFF'], { type: 'audio/wav' });
      await rest.transcribe(wav, undefined, 'rec-1', { target: '01aaaaaaaaaaaaaaaaaaaaaa', local: false });
      await rest.transcribe(wav, undefined, 'rec-1_c000', { target: '01aaaaaaaaaaaaaaaaaaaaaa' });
      await rest.transcribe(wav, undefined, 'rec-1_fb', { target: '01aaaaaaaaaaaaaaaaaaaaaa', fallback: true });
      await rest.transcribe(wav, undefined, 'loc-1', { target: '03bbbbbbbbbbbbbbbbbbbbbb', local: true });
      await rest.transcribe(wav, undefined, 'loc-1_c000', { target: '03bbbbbbbbbbbbbbbbbbbbbb', chunk: true, local: true });
      await rest.transcribe(wav, undefined, 'loc-1_fb', { target: '03bbbbbbbbbbbbbbbbbbbbbb', fallback: true, local: true });
      expect(urls).toEqual([
        `${ROUTES.voiceTranscribe}?id=rec-1&target=01aaaaaaaaaaaaaaaaaaaaaa`,
        `${ROUTES.voiceTranscribe}?id=rec-1_c000&chunk=1&target=01aaaaaaaaaaaaaaaaaaaaaa`,
        `${ROUTES.voiceTranscribe}?id=rec-1_fb&fallback=1&target=01aaaaaaaaaaaaaaaaaaaaaa`,
        `${ROUTES.voiceLocalTranscribe}?id=loc-1&target=03bbbbbbbbbbbbbbbbbbbbbb`,
        `${ROUTES.voiceLocalTranscribe}?id=loc-1_c000&chunk=1&target=03bbbbbbbbbbbbbbbbbbbbbb`,
        `${ROUTES.voiceLocalTranscribe}?id=loc-1_fb&fallback=1&target=03bbbbbbbbbbbbbbbbbbbbbb`,
      ]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('attaches chunking for every ready engine in chat and blocks on mismatch, disabled mode or MediaRecorder fallback (T-413)', () => {
    const base: VoiceStatus = {
      key: 'sk-…1234',
      model: null,
      default_model: 'openai/whisper-1',
      proxy: null,
      engine: 'openrouter',
      codex: { login: 'ready', plan: 'plus', email: 'dev@example.com' },
      openai: { url: 'http://127.0.0.1:8080/v1/audio/transcriptions', model: 'whisper-1', has_key: false },
      local: { model: 'a'.repeat(64), device: null, language: null, idle: 15 },
      voice_target: 'pinned-target-1234567890',
      chunking: { enabled: true, seconds: 10, pause_split: true },
      chunk_target: '01aaaaaaaaaaaaaaaaaaaaaa',
    };

    for (const engine of ['local', 'openrouter', 'openai', 'codex'] as const) {
      const st: VoiceStatus = { ...base, engine };
      expect(canAttachChunking(true, st, st, true)).toBe(true);
      expect(canAttachChunking(true, st, { ...st, chunking: { enabled: false, seconds: 10, pause_split: true } }, true)).toBe(false);
      expect(canAttachChunking(false, st, st, true)).toBe(false);
      expect(canAttachChunking(true, st, st, false)).toBe(false);
    }

    // Engine or pinned voice_target change while mic opens blocks chunking (never mixes local/cloud)
    const loc: VoiceStatus = { ...base, engine: 'local', voice_target: 'local-target-12345678901' };
    const cloud: VoiceStatus = { ...base, engine: 'openrouter', voice_target: 'cloud-target-12345678901' };
    expect(canAttachChunking(true, loc, cloud, true)).toBe(false);
    expect(canAttachChunking(true, loc, { ...loc, voice_target: 'other-local-target-12345' }, true)).toBe(false);
    expect(canAttachChunking(true, loc, { ...loc, local: { model: null, device: null, language: null, idle: 15 } }, true)).toBe(false);
  });

  it('renders MicButton busy indicator when another chat is recording and renders FloatingChatVoice cleanly (T-422)', () => {
    const busyHtml = renderToStaticMarkup(
      createElement(MicButton, {
        onStart: () => {},
        busy: true,
        title: 'Перейти к записи: T-042 · Тест',
        ariaLabel: 'Перейти к записи: T-042 · Тест',
      }),
    );
    expect(busyHtml).toContain('kid-mic-busy');
    expect(busyHtml).toContain('title="Перейти к записи: T-042 · Тест"');

    // Idle chatVoice renders nothing in FloatingChatVoice
    chatVoice.cancel();
    chatVoice.clearNotice();
    setState({ sessions: [], away: [], tasks: [] });
    expect(renderToStaticMarkup(createElement(FloatingChatVoice, { currentSessionId: 'sess-other' }))).toBe('');
  });
});
