import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VOICE_HOTKEY,
  VOICE_HOTKEY_OFF,
  VOICE_HOTKEY_PRESETS,
  captureVoiceHotkey,
  formatVoiceHotkey,
  formatVoiceHotkeyModifiers,
  isModifierKeyEvent,
  isVoiceHotkeyPreset,
  matchesVoiceHotkey,
  parseVoiceHotkey,
  validateVoiceHotkey,
  voiceHotkeyConflict,
  type VoiceHotkeyEvent,
} from './voice-hotkey.js';

const key = (over: Partial<VoiceHotkeyEvent> = {}): VoiceHotkeyEvent => ({
  key: 'q',
  code: 'KeyQ',
  ctrlKey: false,
  shiftKey: false,
  altKey: true,
  metaKey: false,
  isComposing: false,
  ...over,
});

describe('voice hotkey presets & parsing (T-346)', () => {
  it('all presets including default are valid, canonical and conflict-free on Windows and macOS', () => {
    expect(VOICE_HOTKEY_PRESETS).toContain(DEFAULT_VOICE_HOTKEY);
    for (const preset of VOICE_HOTKEY_PRESETS) {
      const parsed = parseVoiceHotkey(preset);
      expect(parsed).not.toBeNull();
      expect(parsed!.canonical).toBe(preset);
      expect(voiceHotkeyConflict(preset, false)).toBeNull();
      expect(voiceHotkeyConflict(preset, true)).toBeNull();
      expect(validateVoiceHotkey(preset, false)).toEqual({ ok: true, value: preset });
      expect(validateVoiceHotkey(preset, true)).toEqual({ ok: true, value: preset });
      expect(isVoiceHotkeyPreset(preset)).toBe(true);
    }
    expect(isVoiceHotkeyPreset('Ctrl+KeyB')).toBe(false);
    expect(isVoiceHotkeyPreset(null)).toBe(false);
  });

  it('normalizes modifier order and aliases and rejects malformed strings', () => {
    expect(parseVoiceHotkey('Shift+Ctrl+Space')?.canonical).toBe('Ctrl+Shift+Space');
    expect(parseVoiceHotkey('option+KeyS')?.canonical).toBe('Alt+KeyS');
    expect(parseVoiceHotkey('cmd+shift+Space')?.canonical).toBe('Shift+Meta+Space');

    for (const bad of ['', 'KeyQ', 'Shift+KeyQ', 'Alt+Alt+KeyQ', 'Alt+Escape', 'Alt+Enter', 'Alt+Tab', 'Ctrl+ArrowUp', 'Alt+Unknown', null, 42]) {
      expect(parseVoiceHotkey(bad)).toBeNull();
    }
  });

  it('formats labels for Windows/Linux and macOS and disabled state', () => {
    expect(formatVoiceHotkey(null, false)).toBe('Выключено');
    expect(formatVoiceHotkey(VOICE_HOTKEY_OFF, true)).toBe('Выключено');
    expect(formatVoiceHotkey('Alt+KeyQ', false)).toBe('Alt+Q');
    expect(formatVoiceHotkey('Alt+KeyQ', true)).toBe('Option+Q');
    expect(formatVoiceHotkey('Ctrl+Shift+Space', false)).toBe('Ctrl+Shift+Space');
    expect(formatVoiceHotkey('Ctrl+Shift+Space', true)).toBe('Ctrl+Shift+Space');
    expect(formatVoiceHotkey('Shift+Meta+KeyE', false)).toBe('Shift+Win+E');
    expect(formatVoiceHotkey('Shift+Meta+KeyE', true)).toBe('Shift+Cmd+E');

    expect(formatVoiceHotkeyModifiers({ ctrlKey: true, altKey: false, shiftKey: true, metaKey: false }, false)).toBe('Ctrl+Shift+…');
    expect(formatVoiceHotkeyModifiers({ ctrlKey: false, altKey: true, shiftKey: false, metaKey: true }, true)).toBe('Option+Cmd+…');
    expect(formatVoiceHotkeyModifiers({ ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }, false)).toBe('');
  });
});

describe('voice hotkey matching across layouts & platforms (T-346)', () => {
  it('matches by physical code identically on EN and RU layouts and macOS Option output', () => {
    expect(matchesVoiceHotkey(key({ key: 'q', code: 'KeyQ', altKey: true }), 'Alt+KeyQ')).toBe(true);
    expect(matchesVoiceHotkey(key({ key: 'й', code: 'KeyQ', altKey: true }), 'Alt+KeyQ')).toBe(true);
    expect(matchesVoiceHotkey(key({ key: 'Й', code: 'KeyQ', altKey: true }), 'Alt+KeyQ')).toBe(true);
    // macOS Option+Q produces 'œ' while physical code remains KeyQ
    expect(matchesVoiceHotkey(key({ key: 'œ', code: 'KeyQ', altKey: true }), 'Alt+KeyQ')).toBe(true);

    expect(matchesVoiceHotkey(key({ key: 'ы', code: 'KeyS', altKey: true }), 'Alt+KeyS')).toBe(true);
    expect(matchesVoiceHotkey(key({ key: 'ф', code: 'KeyA', altKey: true }), 'Alt+KeyA')).toBe(true);
    expect(matchesVoiceHotkey(key({ key: 'м', code: 'KeyV', altKey: true }), 'Alt+KeyV')).toBe(true);
    expect(matchesVoiceHotkey(key({ key: ' ', code: 'Space', ctrlKey: true, shiftKey: true, altKey: false }), 'Ctrl+Shift+Space')).toBe(true);
  });

  it('falls back to key mapping (EN and RU) when code is empty', () => {
    expect(matchesVoiceHotkey(key({ key: 'q', code: '', altKey: true }), 'Alt+KeyQ')).toBe(true);
    expect(matchesVoiceHotkey(key({ key: 'й', code: '', altKey: true }), 'Alt+KeyQ')).toBe(true);
    expect(matchesVoiceHotkey(key({ key: 'ы', code: undefined, altKey: true }), 'Alt+KeyS')).toBe(true);
    expect(matchesVoiceHotkey(key({ key: ' ', code: '', ctrlKey: true, shiftKey: true, altKey: false }), 'Ctrl+Shift+Space')).toBe(true);
  });

  it('rejects wrong modifiers, IME composition, disabled setting and other keys', () => {
    expect(matchesVoiceHotkey(key({ altKey: false }), 'Alt+KeyQ')).toBe(false);
    expect(matchesVoiceHotkey(key({ altKey: true, ctrlKey: true }), 'Alt+KeyQ')).toBe(false);
    expect(matchesVoiceHotkey(key({ altKey: true, shiftKey: true }), 'Alt+KeyQ')).toBe(false);
    expect(matchesVoiceHotkey(key({ altKey: true, metaKey: true }), 'Alt+KeyQ')).toBe(false);
    expect(matchesVoiceHotkey(key({ isComposing: true }), 'Alt+KeyQ')).toBe(false);
    expect(matchesVoiceHotkey(key({ keyCode: 229 }), 'Alt+KeyQ')).toBe(false);
    expect(matchesVoiceHotkey(key(), null)).toBe(false);
    expect(matchesVoiceHotkey(key(), VOICE_HOTKEY_OFF)).toBe(false);
    // Does not interfere with existing QED shortcuts
    expect(matchesVoiceHotkey(key({ key: 'q', code: 'KeyQ', ctrlKey: true, altKey: false }), 'Alt+KeyQ')).toBe(false);
    expect(matchesVoiceHotkey(key({ key: 's', code: 'KeyS', ctrlKey: true, altKey: false }), 'Alt+KeyS')).toBe(false);
  });
});

describe('voice hotkey conflict validation & live capture (T-346)', () => {
  it('blocks existing QED shortcuts, standard text editing, browser and OS reserved keys', () => {
    const blocked = [
      'Ctrl+KeyQ',
      'Ctrl+KeyW',
      'Ctrl+KeyS',
      'Ctrl+KeyJ',
      'Ctrl+Backquote',
      'Ctrl+Shift+KeyF',
      'Ctrl+Digit1',
      'Ctrl+Digit9',
      'Ctrl+KeyA',
      'Ctrl+KeyC',
      'Ctrl+KeyX',
      'Ctrl+KeyV',
      'Ctrl+KeyZ',
      'Ctrl+Shift+KeyZ',
      'Ctrl+KeyY',
      'Ctrl+KeyD',
      'Ctrl+KeyE',
      'Ctrl+KeyF',
      'Ctrl+KeyR',
      'Ctrl+KeyT',
      'Ctrl+KeyN',
      'Ctrl+KeyL',
      'Ctrl+Space',
      'Alt+Space',
      'Alt+F4',
      'Alt+KeyD',
      'Alt+KeyE',
      'Alt+KeyF',
      'Meta+KeyQ',
      'Meta+KeyW',
      'Meta+KeyA',
      'Meta+KeyC',
      'Meta+KeyV',
      'Meta+Space',
    ];
    for (const combo of blocked) {
      const res = validateVoiceHotkey(combo, false);
      expect(res.ok, combo).toBe(false);
    }
  });

  it('allows disabling and non-conflicting custom combinations', () => {
    expect(validateVoiceHotkey(null)).toEqual({ ok: true, value: null });
    expect(validateVoiceHotkey('')).toEqual({ ok: true, value: null });
    expect(validateVoiceHotkey('off')).toEqual({ ok: true, value: null });
    expect(validateVoiceHotkey('Ctrl+KeyB')).toEqual({ ok: true, value: 'Ctrl+KeyB' });
    expect(validateVoiceHotkey('Alt+KeyW')).toEqual({ ok: true, value: 'Alt+KeyW' });
    expect(validateVoiceHotkey('Ctrl+Shift+KeyE')).toEqual({ ok: true, value: 'Ctrl+Shift+KeyE' });
    expect(validateVoiceHotkey('Shift+Meta+Space', true)).toEqual({ ok: true, value: 'Shift+Meta+Space' });
  });

  it('live capture waits on bare modifiers, accepts RU/EN valid keys, and rejects bare or conflicting keys', () => {
    expect(isModifierKeyEvent({ key: 'Control', code: 'ControlLeft' })).toBe(true);
    expect(captureVoiceHotkey(key({ key: 'Alt', code: 'AltLeft', altKey: true }))).toEqual({ kind: 'modifier' });
    expect(captureVoiceHotkey(key({ key: 'Shift', code: 'ShiftLeft', shiftKey: true, altKey: false }))).toEqual({ kind: 'modifier' });

    // RU layout valid custom combo (Alt+Ц → Alt+KeyW)
    const ok = captureVoiceHotkey(key({ key: 'ц', code: 'KeyW', altKey: true }), false);
    expect(ok.kind).toBe('hotkey');
    if (ok.kind === 'hotkey') expect(ok.parsed.canonical).toBe('Alt+KeyW');

    // Bare key / Shift-only key rejected
    expect(captureVoiceHotkey(key({ key: 'q', code: 'KeyQ', altKey: false })).kind).toBe('invalid');
    expect(captureVoiceHotkey(key({ key: 'Q', code: 'KeyQ', altKey: false, shiftKey: true })).kind).toBe('invalid');

    // Conflicting keys rejected with clear Russian reason
    const qedConflict = captureVoiceHotkey(key({ key: 'й', code: 'KeyQ', ctrlKey: true, altKey: false }));
    expect(qedConflict.kind).toBe('invalid');
    if (qedConflict.kind === 'invalid') expect(qedConflict.reason).toContain('QED');

    const editConflict = captureVoiceHotkey(key({ key: 'ф', code: 'KeyA', ctrlKey: true, altKey: false }));
    expect(editConflict.kind).toBe('invalid');
    if (editConflict.kind === 'invalid') expect(editConflict.reason).toContain('редактированием');

    const browserConflict = captureVoiceHotkey(key({ key: 'в', code: 'KeyD', ctrlKey: true, altKey: false }));
    expect(browserConflict.kind).toBe('invalid');
    if (browserConflict.kind === 'invalid') expect(browserConflict.reason).toContain('браузером');

    // IME composition rejected
    expect(captureVoiceHotkey(key({ isComposing: true })).kind).toBe('invalid');
  });
});
