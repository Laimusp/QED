/** Platform transport keys are optional and browsers support different subsets. */
export function bindMediaSession(el: HTMLMediaElement, title: string, track?: (step: -1 | 1) => void) {
  const session = navigator.mediaSession;
  if (!session) return;
  const handlers: Partial<Record<MediaSessionAction, MediaSessionActionHandler>> = {
    play: () => void el.play().catch(() => {}),
    pause: () => el.pause(),
    seekbackward: (e) => {
      el.currentTime = Math.max(0, el.currentTime - (e.seekOffset ?? 10));
    },
    seekforward: (e) => {
      if (Number.isFinite(el.duration)) el.currentTime = Math.min(el.duration, el.currentTime + (e.seekOffset ?? 10));
    },
    seekto: (e) => {
      if (e.seekTime !== undefined && Number.isFinite(el.duration)) el.currentTime = Math.min(el.duration, Math.max(0, e.seekTime));
    },
  };
  if (track) {
    handlers.previoustrack = () => track(-1);
    handlers.nexttrack = () => track(1);
  }
  const actions = Object.keys(handlers) as MediaSessionAction[];
  const bind = (enabled: boolean) => {
    for (const action of actions) {
      try {
        session.setActionHandler(action, enabled ? handlers[action]! : null);
      } catch {
        /* unsupported */
      }
    }
  };
  const sync = () => {
    session.playbackState = el.paused ? 'paused' : 'playing';
    if (el.duration > 0 && Number.isFinite(el.duration)) {
      try {
        session.setPositionState?.({ duration: el.duration, playbackRate: el.playbackRate, position: Math.min(el.duration, el.currentTime) });
      } catch {
        /* optional */
      }
    }
  };
  if (typeof MediaMetadata !== 'undefined') session.metadata = new MediaMetadata({ title, artwork: [{ src: '/favicon.ico' }] });
  bind(true);
  sync();
  const events = ['loadedmetadata', 'play', 'pause', 'seeked', 'ratechange'];
  for (const ev of events) el.addEventListener(ev, sync);
  return () => {
    for (const ev of events) el.removeEventListener(ev, sync);
    bind(false);
    session.metadata = null;
    session.playbackState = 'none';
    try {
      session.setPositionState?.();
    } catch {
      /* optional */
    }
  };
}
