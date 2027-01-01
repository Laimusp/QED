import { describe, expect, it } from 'vitest';
import type { FileFormat } from '../fileview';
import { mediaKey } from './media';
import { viewerKey, type ViewerKey } from './viewerKeys';

function press(code: string, extra?: Partial<ViewerKey>): ViewerKey {
  return { code, key: '', isComposing: false, defaultPrevented: false, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...extra };
}

describe('dialog shortcuts', () => {
  const formats: FileFormat[] = ['video', 'audio', 'image', 'pdf', 'docx', 'pptx', 'sheet', 'sqlite', 'html', 'zip', 'text', 'markdown', 'unknown'];
  it.each(formats)('reserves Shift+arrows for the viewer in %s', (format) => {
    expect(viewerKey(format, press('ArrowLeft', { shiftKey: true }))).toBe(-1);
    expect(viewerKey(format, press('ArrowRight', { shiftKey: true }))).toBe(1);
    expect(viewerKey(format, press('ArrowRight'))).toBe(format === 'image' ? 1 : null);
    expect(viewerKey(format, press('BracketLeft', { key: 'х' }))).toBe(['video', 'audio'].includes(format) ? -1 : null);
    expect(viewerKey(format, press('Slash', { shiftKey: true, key: ',' }))).toBe('help');
    expect(viewerKey(format, press('Digit7', { shiftKey: true, key: '?' }))).toBe('help');
  });

  it.each([false, true])('uses physical media keys with either keyboard layout (video=%s)', (video) => {
    const key = (code: string, key: string, shiftKey = false) => mediaKey(press(code, { key, shiftKey }), video);
    expect([key('KeyK', 'л'), key('Space', ' '), key('KeyJ', 'о'), key('KeyL', 'д'), key('KeyM', 'ь')]).toEqual([
      'toggle',
      'toggle',
      'back',
      'forward',
      'mute',
    ]);
    expect([key('ArrowLeft', ''), key('ArrowRight', ''), key('ArrowRight', '', true)]).toEqual(['left', 'right', null]);
    expect([key('Comma', 'б', true), key('Period', 'ю', true), key('Digit0', '0'), key('Digit9', '9')]).toEqual(['slower', 'faster', 0, 9]);
    expect([key('KeyF', 'а'), key('KeyP', 'з'), key('Period', 'ю')]).toEqual(video ? ['full', 'pip', 'nextFrame'] : [null, null, null]);
  });

  it('does not steal IME, already handled or modified shortcuts', () => {
    for (const extra of [{ defaultPrevented: true }, { isComposing: true }, { ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      expect(viewerKey('image', press('ArrowLeft', extra))).toBeNull();
      expect(mediaKey(press('KeyK', extra), true)).toBeNull();
    }
  });
});
