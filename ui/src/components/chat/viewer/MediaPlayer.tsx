import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { IcCollapse, IcExpand, IcMusic, IcPause, IcPlay, IcSoundOff, IcSoundOn, IcSplit } from '../../../icons2';
import { deviceOs } from '../../../remote/device';
import { fileSizeWords } from '../fileview';
import type { StageProps } from './stage';
import { mediaKey, playerPrefs, position, positionKey, savePrefs, speedStep, timeText, type PlayerPrefs } from './media';
import { bindMediaSession } from './mediaSession';
import { canFloat, floating, fullScreen, useVideoGestures } from './videoControls';
import { useStageKey, useViewer } from './useZoom';
import { clamp } from './zoom';
import './player.css';

export function MediaPlayer({ file, url, video, onFail }: StageProps & { video: boolean }) {
  const { touch, swipe, many } = useViewer();
  const os = deviceOs({ ua: navigator.userAgent, touch: navigator.maxTouchPoints });
  const ios = os === 'iPhone' || os === 'iPad';
  const media = useRef<HTMLMediaElement | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [prefs, setPrefs] = useState(playerPrefs);
  const settings = useRef(prefs);
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(NaN);
  const [time, setTime] = useState(0);
  const [resume, setResume] = useState(0);
  const [pip, setPip] = useState(false);
  const [full, setFull] = useState(false);
  const [hud, setHud] = useState('');
  const [visible, setVisible] = useState(true);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hudTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const frameTime = useRef(1 / 30);
  const holding = useRef(false);
  const fail = useCallback(
    (code?: number) => {
      onFail(
        code === 2
          ? 'соединение прервалось, откройте файл ещё раз'
          : video
            ? 'браузер не смог прочитать видео. Возможно, он не поддерживает кодек файла, например HEVC в MOV'
            : 'браузер не смог прочитать звук. Возможно, формат записи не поддерживается',
      );
    },
    [onFail, video],
  );

  const reveal = useCallback(() => {
    setVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    if (video) hideTimer.current = setTimeout(() => setVisible(false), 2500);
  }, [video]);
  const flash = (text: string) => {
    if (hudTimer.current) clearTimeout(hudTimer.current);
    setHud(text);
    hudTimer.current = setTimeout(() => setHud(''), 700);
  };
  const change = (patch: Partial<PlayerPrefs>) => {
    const p = (settings.current = { ...settings.current, ...patch });
    setPrefs(p);
    savePrefs(p);
    const el = media.current!;
    if (!ios) el.volume = p.volume;
    el.muted = p.muted;
    el.playbackRate = holding.current ? 2 : p.speed;
  };

  useLayoutEffect(() => {
    const el = media.current!;
    const p = settings.current;
    el.muted = p.muted;
    if (!ios) el.volume = p.volume;
    el.defaultPlaybackRate = el.playbackRate = p.speed;
    const key = positionKey(url, file.size);
    let loaded = false;
    let last = 0;
    const remember = () => {
      if (loaded) position(key, el.duration, el.ended ? 0 : el.currentTime);
    };
    const sync = () => {
      setTime(el.currentTime);
      if (Date.now() - last >= 3000) {
        remember();
        last = Date.now();
      }
    };
    const ready = () => {
      setDuration(el.duration);
      if (video) setPip(canFloat(el as HTMLVideoElement));
      if (loaded || !(el.duration > 0) || !Number.isFinite(el.duration)) return;
      loaded = true;
      const t = position(key, el.duration);
      if (t) {
        el.currentTime = t;
        setResume(t);
      }
    };
    const resize = () => setFull(document.fullscreenElement === box.current);
    el.addEventListener('loadedmetadata', ready);
    el.addEventListener('durationchange', ready);
    el.addEventListener('timeupdate', sync);
    el.addEventListener('pause', remember);
    el.addEventListener('ended', remember);
    document.addEventListener('fullscreenchange', resize);
    window.addEventListener('pagehide', remember);
    if (el.readyState >= 1) ready();
    // WebKit can reject an unsupported source before React receives the error event.
    if (el.error) fail(el.error.code);
    else
      void el.play().catch(() => {
        if (el !== media.current) return;
        if (el.error) fail(el.error.code);
        else setPlaying(!el.paused); // autoplay denied: leave the play button available
      });
    return () => {
      remember();
      el.removeEventListener('loadedmetadata', ready);
      el.removeEventListener('durationchange', ready);
      el.removeEventListener('timeupdate', sync);
      el.removeEventListener('pause', remember);
      el.removeEventListener('ended', remember);
      document.removeEventListener('fullscreenchange', resize);
      window.removeEventListener('pagehide', remember);
      el.pause();
      if (document.pictureInPictureElement === el) void document.exitPictureInPicture().catch(() => {});
      if (hideTimer.current) clearTimeout(hideTimer.current);
      if (hudTimer.current) clearTimeout(hudTimer.current);
    };
  }, [url, file.size, ios, video, fail]);

  useEffect(() => bindMediaSession(media.current!, file.name, many ? swipe : undefined), [file.name, many, swipe]);
  useEffect(() => {
    if (!resume) return;
    const timer = setTimeout(() => setResume(0), 6500);
    return () => clearTimeout(timer);
  }, [resume]);

  // Estimate frame duration from presented frames. No continuous animation loop for a paused or background player.
  useEffect(() => {
    if (!video || !playing) return;
    const el = media.current as HTMLVideoElement;
    if (!el.requestVideoFrameCallback) return;
    let second: number | undefined;
    const first = el.requestVideoFrameCallback((_, a) => {
      second = el.requestVideoFrameCallback((_, b) => {
        const step = (b.mediaTime - a.mediaTime) / (b.presentedFrames - a.presentedFrames);
        if (step > 0 && step <= 0.25) frameTime.current = step;
      });
    });
    return () => {
      el.cancelVideoFrameCallback(first);
      if (second !== undefined) el.cancelVideoFrameCallback(second);
    };
  }, [video, playing]);

  const seek = (t: number) => {
    const el = media.current!;
    if (!Number.isFinite(el.duration)) return;
    el.currentTime = clamp(t, 0, el.duration);
    setTime(el.currentTime);
    setResume(0);
  };
  const skip = (sec: number) => {
    seek(media.current!.currentTime + sec);
    flash(`${sec > 0 ? '+' : '−'}${Math.abs(sec)} с`);
  };
  const toggle = () => {
    const el = media.current!;
    if (el.paused)
      void el.play().catch(() => {
        if (el.error) fail(el.error.code);
        else flash('Нажмите для запуска');
      });
    else el.pause();
    flash(el.paused ? 'Пауза' : 'Пуск');
  };
  const volume = (v: number) => {
    if (ios) return flash('Громкость меняется кнопками устройства');
    const value = clamp(v, 0, 1);
    change({ volume: value, muted: value === 0 });
    flash(`Громкость ${Math.round(value * 100)} %`);
  };
  const mute = () => {
    const muted = !settings.current.muted;
    change({ muted, volume: settings.current.volume || 0.5 });
    flash(muted ? 'Без звука' : 'Звук включён');
  };
  const speed = (dir: -1 | 1, cycle = false) => {
    const value = speedStep(settings.current.speed, dir, cycle);
    change({ speed: value });
    flash(`${value}×`);
  };
  const expand = () => void fullScreen(media.current as HTMLVideoElement, box.current!, os === 'iPhone').catch(() => flash('Полный экран недоступен'));
  const float = () => void floating(media.current as HTMLVideoElement).catch(() => flash('Мини-окно недоступно'));
  const gestures = useVideoGestures(
    toggle,
    reveal,
    (dir) => skip(dir * 10),
    (on) => {
      if (!media.current) return;
      holding.current = on;
      media.current.playbackRate = on ? 2 : settings.current.speed;
      flash(`${media.current.playbackRate}×`);
    },
  );

  useStageKey((e) => {
    const el = media.current!;
    if (e.code === 'Escape' && document.fullscreenElement === box.current) {
      expand();
      return true;
    }
    const key = mediaKey(e, video);
    if (key === null) return false;
    if (e.repeat && ['toggle', 'mute', 'full', 'pip'].includes(String(key))) return true;
    if (typeof key === 'number') {
      seek((el.duration * key) / 10);
      flash(`${key * 10} %`);
    } else
      switch (key) {
        case 'toggle':
          toggle();
          break;
        case 'left':
          skip(-5);
          break;
        case 'right':
          skip(5);
          break;
        case 'back':
          skip(-10);
          break;
        case 'forward':
          skip(10);
          break;
        case 'quieter':
          volume(el.volume - 0.05);
          break;
        case 'louder':
          volume(el.volume + 0.05);
          break;
        case 'mute':
          mute();
          break;
        case 'slower':
          speed(-1);
          break;
        case 'faster':
          speed(1);
          break;
        case 'full':
          expand();
          break;
        case 'pip':
          float();
          break;
        case 'prevFrame':
        case 'nextFrame':
          if (el.paused) {
            seek(el.currentTime + (key === 'prevFrame' ? -1 : 1) * frameTime.current);
            flash(`${el.currentTime.toFixed(3)} с`);
          }
          break;
      }
    return true;
  });

  const events = {
    src: url,
    onPlay: () => {
      setPlaying(true);
      reveal();
    },
    onPause: () => setPlaying(false),
    onError: () => fail(media.current?.error?.code),
  };
  const Play = playing ? IcPause : IcPlay;
  const Sound = prefs.muted ? IcSoundOff : IcSoundOn;
  const play = (
    <button type="button" className="btn icon player-play" aria-label={playing ? 'Пауза' : 'Воспроизвести'} title="Пуск и пауза (пробел)" onClick={toggle}>
      <Play size={video ? 22 : 28} />
    </button>
  );
  const elapsed = timeText(time);
  const total = timeText(duration);
  return (
    <div
      ref={box}
      className={`player ${video ? 'player-video' : 'fv-audio'}${playing && !visible ? ' quiet' : ''}`}
      onPointerMove={(e) => {
        if (video && e.pointerType === 'mouse') reveal();
      }}
      onFocus={reveal}
    >
      {video ? (
        <video
          ref={(el) => {
            media.current = el;
          }}
          className="fv-video"
          tabIndex={-1}
          playsInline
          {...events}
          {...gestures}
          onContextMenu={(e) => {
            if (touch) e.preventDefault();
          }}
        />
      ) : (
        <>
          <audio
            ref={(el) => {
              media.current = el;
            }}
            {...events}
          />
          <IcMusic size={32} />
          <div className="fv-audio-name">{file.name}</div>
          <div className="player-transport">
            <button type="button" className="btn ghost" aria-label="Назад на 10 секунд" onClick={() => skip(-10)}>
              −10 с
            </button>
            {play}
            <button type="button" className="btn ghost" aria-label="Вперёд на 10 секунд" onClick={() => skip(10)}>
              +10 с
            </button>
          </div>
        </>
      )}
      {video && !playing && (
        <button
          type="button"
          className="btn icon player-center"
          aria-label="Запустить видео"
          onClick={() => {
            media.current?.focus();
            toggle();
          }}
        >
          <IcPlay size={32} />
        </button>
      )}
      <div className="player-controls">
        <input
          type="range"
          className="player-seek"
          aria-label="Перемотка"
          aria-valuetext={`${elapsed} из ${total}`}
          min="0"
          max={Number.isFinite(duration) ? duration : 0}
          step="any"
          value={time}
          disabled={!Number.isFinite(duration)}
          onChange={(e) => {
            seek(+e.target.value);
            reveal();
          }}
        />
        <div className="player-row">
          {video && play}
          <span className="player-time">
            {elapsed} / {total}
          </span>
          {!video && <span className="player-size">{fileSizeWords(file.size)}</span>}
          <span className="spacer" />
          <button
            type="button"
            className="btn ghost player-speed"
            aria-label={`Скорость ${prefs.speed}×`}
            title="Скорость воспроизведения"
            onClick={() => speed(1, true)}
          >
            {prefs.speed}×
          </button>
          <button
            type="button"
            className="btn ghost icon"
            aria-label={prefs.muted ? 'Включить звук' : 'Выключить звук'}
            title="Включить или выключить звук (M)"
            onClick={mute}
          >
            <Sound />
          </button>
          {!ios && (!touch || video) && (
            <input
              type="range"
              className="player-volume"
              min="0"
              max="1"
              step="0.01"
              aria-label="Громкость"
              value={prefs.muted ? 0 : prefs.volume}
              onChange={(e) => volume(+e.target.value)}
            />
          )}
          {video && pip && (
            <button type="button" className="btn ghost icon" aria-label="Картинка в картинке" title="Картинка в картинке (P)" onClick={float}>
              <IcSplit />
            </button>
          )}
          {video && (
            <button type="button" className="btn ghost icon" aria-label={full ? 'Свернуть' : 'На весь экран'} title="Полный экран (F)" onClick={expand}>
              {full ? <IcCollapse /> : <IcExpand />}
            </button>
          )}
        </div>
      </div>
      {!!resume && (
        <button type="button" className="btn player-resume" onClick={() => seek(0)}>
          С {timeText(resume)} · С начала
        </button>
      )}
      {hud && (
        <div className="player-hud" role="status">
          {hud}
        </div>
      )}
    </div>
  );
}
