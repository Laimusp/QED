import { afterEach, describe, expect, it, vi } from 'vitest';
import { playerPrefs, position, positionKey, savePrefs, speedStep, timeText } from './media';
import { bindMediaSession } from './mediaSession';
import { floating, fullScreen } from './videoControls';

afterEach(() => vi.unstubAllGlobals());

function storage() {
  const items = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => items.get(key), setItem: (key: string, value: string) => items.set(key, value) });
  return items;
}

describe('video and audio', () => {
  it('displays unknown durations, minutes, hours and cycles speed', () => {
    expect([NaN, 0, 75.99, 3600, 3983].map(timeText)).toEqual(['–:––', '0:00', '1:15', '1:00:00', '1:06:23']);
    expect([speedStep(1, -1), speedStep(1.25, 1), speedStep(2, 1), speedStep(2, 1, true)]).toEqual([1, 1.5, 2, 1]);
  });
  it('starts fresh, keeps valid preferences and tolerates disabled or corrupt storage', () => {
    const items = storage();
    const defaults = { muted: false, speed: 1, volume: 1 };
    expect(playerPrefs()).toEqual(defaults);
    savePrefs({ muted: true, speed: 1.25, volume: 0.35 });
    expect(playerPrefs()).toEqual({ muted: true, speed: 1.25, volume: 0.35 });
    items.set('qed.player', '{"speed":99,"volume":5,"muted":"no"}');
    expect(playerPrefs()).toEqual(defaults);
    items.set('qed.player', '{');
    expect(playerPrefs()).toEqual(defaults);
    vi.stubGlobal('localStorage', undefined);
    savePrefs(defaults);
    expect(position('a', 100)).toBe(0);
  });
  it('keeps the most recent 50 positions without paths, clearing the first and final seconds', () => {
    const items = storage();
    const key = positionKey('/files/sample.mp3', 1024);
    position(key, 60, 12);
    expect(position(key, 60)).toBe(12);
    expect(items.get('qed.player.positions')).not.toContain('sample.mp3');
    expect(position(key, 15)).toBe(0);
    for (const t of [3, 57, 65]) {
      position(key, 60, t);
      expect(position(key, 60)).toBe(0);
    }
    for (let i = 0; i < 50; i++) position(String(i), 90, 8);
    position('0', 90, 12);
    position('50', 90, 13);
    expect(position('0', 90)).toBe(12);
    expect(position('1', 90)).toBe(0);
    expect(position('50', 90)).toBe(13);
  });
  it('installs transport handlers and clears them when the player is removed', () => {
    const handlers = new Map<string, MediaSessionActionHandler>();
    const mediaSession = { setActionHandler: (name: string, fn: MediaSessionActionHandler) => handlers.set(name, fn), metadata: null };
    vi.stubGlobal('navigator', { mediaSession });
    vi.stubGlobal(
      'MediaMetadata',
      class {
        constructor(public options: object) {}
      },
    );
    const el = Object.assign(new EventTarget(), { currentTime: 9, duration: 50, play: vi.fn(async () => {}), pause: vi.fn() });
    const go = vi.fn();
    const remove = bindMediaSession(el as unknown as HTMLMediaElement, 'sample', go)!;
    handlers.get('seekbackward')!({ action: 'seekbackward' });
    expect(el.currentTime).toBe(0);
    handlers.get('seekto')!({ action: 'seekto', seekTime: 35 });
    expect(el.currentTime).toBe(35);
    handlers.get('nexttrack')!({ action: 'nexttrack' });
    expect(go).toHaveBeenCalledWith(1);
    handlers.get('pause')!({ action: 'pause' });
    expect(el.pause).toHaveBeenCalledOnce();
    remove();
    expect(mediaSession.metadata).toBeNull();
    expect([...handlers.values()].every((h) => h === null)).toBe(true);
  });
  it('uses the native video methods when Safari lacks standard mini-window and fullscreen support', async () => {
    vi.stubGlobal('document', {});
    const webkitEnterFullscreen = vi.fn();
    const webkitSetPresentationMode = vi.fn();
    const video = { webkitEnterFullscreen, webkitSetPresentationMode } as unknown as HTMLVideoElement;
    await fullScreen(video, {} as HTMLElement, true);
    await floating(video);
    expect(webkitEnterFullscreen).toHaveBeenCalledOnce();
    expect(webkitSetPresentationMode).toHaveBeenCalledWith('picture-in-picture');
  });
});
