import { afterEach, describe, expect, it } from 'vitest';
import { chatVoiceHotkeyAction, isVoiceHotkeyCapturing, setVoiceHotkeyCapturing, type ChatVoiceHotkeyGuard } from './hotkey';

const base = (over: Partial<ChatVoiceHotkeyGuard> = {}): ChatVoiceHotkeyGuard => ({
  active: true,
  shown: true,
  can: true,
  voiceEnabled: true,
  phase: 'idle',
  capturing: false,
  dialogOpen: false,
  inTerminal: false,
  inExternalInput: false,
  hasOtherMenu: false,
  rewinding: false,
  ...over,
});

describe('chat voice hotkey state machine (T-346)', () => {
  afterEach(() => {
    setVoiceHotkeyCapturing(false);
  });

  it('starts recording when idle in an active open chat and stops into field when recording', () => {
    expect(chatVoiceHotkeyAction(base())).toBe('start');
    expect(chatVoiceHotkeyAction(base({ phase: 'recording' }))).toBe('stop');
    expect(chatVoiceHotkeyAction(base({ phase: 'starting' }))).toBe('cancel');
    expect(chatVoiceHotkeyAction(base({ phase: 'busy' }))).toBe('swallow');
  });

  it('ignores when chat is hidden/collapsed/covered, inside terminal, modal dialog, capture mode or external input', () => {
    for (const flag of [
      { active: false },
      { capturing: true },
      { dialogOpen: true },
      { inTerminal: true },
      { inExternalInput: true },
    ] as const) {
      expect(chatVoiceHotkeyAction(base(flag))).toBe('ignore');
      expect(chatVoiceHotkeyAction(base({ phase: 'recording', ...flag }))).toBe('ignore');
    }
  });

  it('does not start when composer is unavailable, voice is unsupported, menu or rewind is open — but still stops active recording', () => {
    for (const flag of [
      { shown: false },
      { can: false },
      { voiceEnabled: false },
      { hasOtherMenu: true },
      { rewinding: true },
    ] as const) {
      expect(chatVoiceHotkeyAction(base(flag))).toBe('ignore');
    }
    // If already recording (e.g. session transitioned or menu appeared), hotkey can still stop recording cleanly
    expect(chatVoiceHotkeyAction(base({ phase: 'recording', hasOtherMenu: true }))).toBe('stop');
  });

  it('tracks custom shortcut capture mode', () => {
    expect(isVoiceHotkeyCapturing()).toBe(false);
    setVoiceHotkeyCapturing(true);
    expect(isVoiceHotkeyCapturing()).toBe(true);
    setVoiceHotkeyCapturing(false);
    expect(isVoiceHotkeyCapturing()).toBe(false);
  });
});
