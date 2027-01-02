import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { IcCollapse, IcExpand, IcMusic, IcPause, IcPlay, IcSoundOff, IcSoundOn, IcSplit } from '../../../icons2';
import { deviceOs } from '../../../remote/device';
import { fileSizeWords } from '../fileview';
import type { StageProps } from './stage';
import { mediaKey, playerPrefs, position, positionKey, savePrefs, speedStep, timeText, type PlayerPrefs } from './media';
import { bindMediaSession } from './mediaSession';
import { PlayerSlider } from './PlayerSlider';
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
  const inlineVol = useRef<HTMLDivElement>(null);
  const soundset = useRef<HTMLDivElement>(null);
  const [prefs, setPrefs] = useState(playerPrefs);
  const settings = useRef(prefs);
  const [playing, setPlaying] = useState(false);
  const [holdingFast, setHoldingFast] = useState(false);
  const [duration, setDuration] = useState(NaN);
  const [time, setTime] = useState(0);
  const [resume, setResume] = useState(0);
  const [pip, setPip] = useState(false);
  const [inPip, setInPip] = useState(false);
  const [full, setFull] = useState(false);
  const [hud, setHud] = useState('');
  const [visible, setVisible] = useState(true);
  const [interacting, setInteracting] = useState(false);
  const [popvol, setPopvol] = useState(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hudTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const popTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const frameTime = useRef(1 / 30);
  const holding = useRef(false);
  const interactingRef = useRef(false);
  const popvolRef = useRef(false);
  const quietRef = useRef(false);
  interactingRef.current = interacting;
  popvolRef.current = popvol;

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
    if (video) {
      hideTimer.current = setTimeout(() => {
        if (interactingRef.current || popvolRef.current) reveal();
        else setVisible(false);
      }, 2500);
    }
  }, [video]);

  const popSoon = useCallback(() => {
    if (popTimer.current) clearTimeout(popTimer.current);
    popTimer.current = setTimeout(() => {
      if (interactingRef.current) popSoon();
      else {
        setPopvol(false);
        reveal();
      }
    }, 2900);
  }, [reveal]);

  const closePopvol = useCallback(() => {
    if (popTimer.current) clearTimeout(popTimer.current);
    setPopvol(false);
    reveal();
  }, [reveal]);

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
    const onEnterPip = () => setInPip(true);
    const onLeavePip = () => setInPip(false);
    const onWebkitPresentation = () => {
      const mode = (el as HTMLVideoElement & { webkitPresentationMode?: string }).webkitPresentationMode;
      setInPip(mode === 'picture-in-picture');
    };
    el.addEventListener('loadedmetadata', ready);
    el.addEventListener('durationchange', ready);
    el.addEventListener('timeupdate', sync);
    el.addEventListener('pause', remember);
    el.addEventListener('ended', remember);
    if (video) {
      el.addEventListener('enterpictureinpicture', onEnterPip);
      el.addEventListener('leavepictureinpicture', onLeavePip);
      el.addEventListener('webkitpresentationmodechanged', onWebkitPresentation);
    }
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
      if (video) {
        el.removeEventListener('enterpictureinpicture', onEnterPip);
        el.removeEventListener('leavepictureinpicture', onLeavePip);
        el.removeEventListener('webkitpresentationmodechanged', onWebkitPresentation);
      }
      document.removeEventListener('fullscreenchange', resize);
      window.removeEventListener('pagehide', remember);
      el.pause();
      if (document.pictureInPictureElement === el) void document.exitPictureInPicture().catch(() => {});
      if (hideTimer.current) clearTimeout(hideTimer.current);
      if (hudTimer.current) clearTimeout(hudTimer.current);
      if (popTimer.current) clearTimeout(popTimer.current);
    };
  }, [url, file.size, ios, video, fail]);

  useEffect(() => bindMediaSession(media.current!, file.name, many ? swipe : undefined), [file.name, many, swipe]);
  useEffect(() => {
    if (!resume) return;
    const timer = setTimeout(() => setResume(0), 6500);
    return () => clearTimeout(timer);
  }, [resume]);

  useEffect(() => {
    if (!popvol) return;
    const outside = (e: PointerEvent) => {
      if (soundset.current && e.target instanceof Node && !soundset.current.contains(e.target)) closePopvol();
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [popvol, closePopvol]);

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
    reveal();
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
    reveal();
  };
  const volume = (v: number, fromPopover = false) => {
    if (ios) return flash('Громкость меняется кнопками устройства');
    const value = clamp(v, 0, 1);
    change({ volume: value, muted: value === 0 });
    flash(`Громкость ${Math.round(value * 100)} %`);
    reveal();
    if (fromPopover) popSoon();
  };
  const mute = (allowPopover = false) => {
    const muted = !settings.current.muted;
    change({ muted, volume: settings.current.volume || 0.5 });
    flash(muted ? 'Без звука' : 'Звук включён');
    reveal();
    if (allowPopover && !ios && inlineVol.current && !inlineVol.current.getClientRects().length) {
      setPopvol(true);
      popSoon();
    }
  };
  const speed = (dir: -1 | 1, cycle = false) => {
    const value = speedStep(settings.current.speed, dir, cycle);
    change({ speed: value });
    flash(`${value}×`);
    reveal();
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
      setHoldingFast(on);
      media.current.playbackRate = on ? 2 : settings.current.speed;
      flash(`${media.current.playbackRate}×`);
      reveal();
    },
    () => {
      if (quietRef.current) reveal();
      else toggle();
    },
  );

  useStageKey((e) => {
    const el = media.current!;
    if (e.code === 'Escape') {
      if (popvolRef.current) {
        closePopvol();
        return true;
      }
      if (document.fullscreenElement === box.current) {
        expand();
        return true;
      }
      return false;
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
          mute(false);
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

  const onDragChange = useCallback(
    (dragging: boolean) => {
      setInteracting(dragging);
      if (!dragging) {
        reveal();
        if (popvolRef.current) popSoon();
      }
    },
    [reveal, popSoon],
  );

  const events = {
    src: url,
    onPlay: () => {
      setPlaying(true);
      reveal();
    },
    onPause: () => {
      setPlaying(false);
      setVisible(true);
    },
    onError: () => fail(media.current?.error?.code),
  };

  const quiet = video && playing && !visible && !interacting && !popvol;
  quietRef.current = quiet;
  const Play = playing ? IcPause : IcPlay;
  const Sound = prefs.muted ? IcSoundOff : IcSoundOn;
  const elapsed = timeText(time);
  const total = timeText(duration);
  const hasDuration = Number.isFinite(duration) && duration > 0;
  const pct = Math.round((prefs.muted ? 0 : prefs.volume) * 100);
  const shownSpeed = holdingFast ? 2 : prefs.speed;

  const playButton = (
    <button
      type="button"
      className="btn key light"
      data-do="play"
      aria-label={playing ? 'Пауза' : 'Воспроизвести'}
      title="Пуск и пауза (пробел)"
      onClick={toggle}
    >
      <Play size={22} />
    </button>
  );

  const timepair = (
    <span className="timepair">
      <span className="elapsed">{elapsed}</span>
      <i>/</i>
      <span className="total">{total}</span>
    </span>
  );

  const seekSlider = (
    <PlayerSlider
      className="seek"
      label="Перемотка"
      min={0}
      max={hasDuration ? duration : 0}
      value={hasDuration ? time : 0}
      step={5}
      disabled={!hasDuration}
      valueText={`${elapsed} из ${total}`}
      formatTooltip={timeText}
      onChange={seek}
      onDragChange={onDragChange}
    />
  );

  const speedButton = (
    <button
      type="button"
      className="btn key rate"
      data-do="speed"
      aria-label={`Скорость ${shownSpeed}×`}
      title="Скорость воспроизведения"
      onClick={() => speed(1, true)}
    >
      {shownSpeed}×
    </button>
  );

  const soundControls = (
    <div ref={soundset} className="soundset">
      <button
        type="button"
        className="btn key"
        data-do="mute"
        aria-label={prefs.muted ? 'Включить звук' : 'Выключить звук'}
        aria-pressed={prefs.muted}
        title="Включить или выключить звук (M)"
        onClick={() => mute(true)}
      >
        <Sound />
      </button>
      {!ios && (
        <>
          <PlayerSlider
            sliderRef={inlineVol}
            className="volume"
            label="Громкость"
            min={0}
            max={100}
            value={pct}
            step={5}
            snap={1}
            valueNow={pct}
            valueText={`${pct} %`}
            onChange={(n) => volume(n / 100)}
            onDragChange={onDragChange}
          />
          {popvol && (
            <div className="popvol">
              <PlayerSlider
                className="volume"
                label="Громкость"
                min={0}
                max={100}
                value={pct}
                step={5}
                snap={1}
                valueNow={pct}
                valueText={`${pct} %`}
                onChange={(n) => volume(n / 100, true)}
                onDragChange={onDragChange}
              />
              <span>{pct} %</span>
            </div>
          )}
        </>
      )}
    </div>
  );

  return (
    <div
      ref={box}
      role="group"
      aria-label="Управление воспроизведением"
      className={`player ${video ? 'film' : 'paper'}${playing ? ' playing' : ''}${quiet ? ' quiet' : ''}${interacting ? ' interacting' : ''}`}
      onPointerMove={(e) => {
        if (video && e.pointerType === 'mouse') reveal();
      }}
      onFocus={reveal}
    >
      {video ? (
        <>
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
          {!playing && (
            <button
              type="button"
              className="btn icon center"
              data-do="play"
              aria-label="Запустить видео"
              onClick={() => {
                media.current?.focus();
                toggle();
              }}
            >
              <IcPlay size={26} />
            </button>
          )}
          <div className="bar auto">
            {playButton}
            {timepair}
            {seekSlider}
            {speedButton}
            {soundControls}
            <i className="rule" aria-hidden="true" />
            {pip && (
              <button
                type="button"
                className="btn key"
                data-do="pip"
                aria-label="Картинка в картинке"
                aria-pressed={inPip}
                title="Картинка в картинке (P)"
                onClick={float}
              >
                <IcSplit />
              </button>
            )}
            <button
              type="button"
              className="btn key"
              data-do="full"
              aria-label={full ? 'Свернуть' : 'На весь экран'}
              title={full ? 'Свернуть (F)' : 'Полный экран (F)'}
              onClick={expand}
            >
              {full ? <IcCollapse /> : <IcExpand />}
            </button>
          </div>
        </>
      ) : (
        <>
          <audio
            ref={(el) => {
              media.current = el;
            }}
            {...events}
          />
          <div className="meta">
            <IcMusic size={20} />
            <strong title={file.name}>{file.name}</strong>
            <small>{fileSizeWords(file.size)}</small>
          </div>
          {seekSlider}
          <div className="bar">
            <div className="skips">
              <button type="button" className="btn key skip" aria-label="Назад на 10 секунд" onClick={() => skip(-10)}>
                −10 с
              </button>
              {playButton}
              <button type="button" className="btn key skip" aria-label="Вперёд на 10 секунд" onClick={() => skip(10)}>
                +10 с
              </button>
            </div>
            {timepair}
            <span className="spacer" />
            {speedButton}
            {soundControls}
          </div>
        </>
      )}
      {hud && (
        <div className="player-hud" role="status">
          {hud}
        </div>
      )}
      {!!resume && (
        <button
          type="button"
          className="btn player-resume"
          onClick={() => {
            seek(0);
            flash('С начала');
          }}
        >
          <b>С {timeText(resume)}</b>
          <em>·</em>
          С начала
        </button>
      )}
    </div>
  );
}
